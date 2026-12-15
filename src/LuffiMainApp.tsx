import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Award,
  Bookmark,
  BookOpen,
  Compass,
  Film,
  GraduationCap,
  Home,
  Library,
  Music,
  Shield,
  Sparkles,
  Tv,
  User as UserIcon,
} from 'lucide-react';
import {
  getRedirectResult,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import { auth, formatAuthError, googleProvider, isAllowedAuthSession, popupResolver, signInWithAdminPassword } from './lib/firebase';
import { logoutLicenseSession } from './services/licenseService';
import {
  DEFAULT_HOMEPAGE_SECTIONS,
  DEFAULT_PREFERENCES,
  addSearchHistory,
  deleteSearchHistoryEntry,
  ensureUserProfile,
  fetchAllMedia,
  fetchCategories,
  fetchExternalSources,
  fetchHomepageConfig,
  fetchJellyfinConfig,
  fetchSearchHistory,
  fetchUserLibrary,
  incrementMediaViewCount,
  isVerifiedAdminEmail,
  subscribeToHomepageConfig,
  upsertUserLibraryEntry,
} from './services/firestoreService';
import { aiRecommendMedia, aiSearchCatalog } from './services/nvidiaAiService';
import {
  checkMediaAccess,
  fetchPremiumTiers,
  fetchUserEntitlement,
} from './services/premiumService';
import { categoryPluralLabel, formatCompactNumber, matchesTopPill } from './lib/validators';
import {
  fetchCatalogStatsAsync,
  getBundledCatalogItems,
  loadFullCatalogAsync,
  mergeCatalogWithFirestore,
  normalizeMediaTitleKey,
  type CatalogStatsSnapshot,
} from './services/universalSeed';
import type {
  ActiveTab,
  AppView,
  CategoryItem,
  ExternalSource,
  HomepageConfig,
  JellyfinConfig,
  JellyfinSession,
  MediaCategory,
  MediaItem,
  NvidiaAiConfig,
  OmdbApiConfig,
  PremiumTier,
  SearchHistoryEntry,
  TopFilterPill,
  UserEntitlement,
  UserLibraryEntry,
  UserProfile,
} from './types';
import { ErrorBoundary } from './components/ErrorBoundary';
import { MediaCard } from './components/MediaCard';
import { SearchBar } from './components/SearchBar';
import { CategoryBrowseView } from './components/CategoryBrowseView';
import { MediaDetailView } from './components/MediaDetailView';
import { MediaPlayerView } from './components/MediaPlayerView';
import { MiniAudioPlayer } from './components/MiniAudioPlayer';
import { AdminPanelView } from './components/AdminPanelView';
import {
  BookmarksView,
  LibraryView,
  ProfileView,
} from './components/ProfileAndLibraryViews';
import { UserPremiumView } from './components/UserPremiumView';
import { RewardedAdModal } from './components/RewardedAdModal';
import { LegalView } from './components/LegalViews';
import { AggregatorWelcomePopup } from './components/AggregatorWelcomePopup';
import { RadioactiveEventOverlay } from './components/RadioactiveEventOverlay';

// ============================================================================
// NVIDIA AI API CONFIGURATION
// Note: A frontend API key is publicly exposed. Use a backend proxy before
// production deployment. Replace `apiKey` below with your NVIDIA AI API key
// (or configure NVIDIA_API_KEY in the server environment).
// ============================================================================
export const NVIDIA_AI_CONFIG: NvidiaAiConfig = {
  apiKey: 'YOUR_NVIDIA_API_KEY_HERE',
  endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
  model: 'meta/llama-3.1-70b-instruct',
};

// ============================================================================
// OMDB API CONFIGURATION
// OMDb API keys auto-rotate on quota exhaustion.
// ============================================================================
export const OMDB_API_CONFIG: OmdbApiConfig = {
  apiKey: '493ad2ce',
  apiKeys: ['493ad2ce', '74ec3cf3', 'e6de6623'],
  endpoint: 'https://www.omdbapi.com/',
};

const TOP_PILLS: { key: TopFilterPill; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'videos', label: 'Videos' },
  { key: 'music', label: 'Music' },
  { key: 'courses', label: 'Courses' },
  { key: 'pdfs', label: 'PDFs' },
];

const ADMIN_SUBSECTIONS = new Set([
  'overview',
  'content',
  'premium',
  'categories',
  'homepage',
  'sources',
  'users',
]);

function parsePathnameToView(pathname: string): AppView | null {
  const p = pathname.toLowerCase().replace(/\/+$/, '');
  if (p === '/privacy') return { name: 'privacy' };
  if (p === '/terms') return { name: 'terms' };
  if (p === '/premium') return { name: 'tab', tab: 'premium' };
  if (p === '/admin') return { name: 'admin', subSection: 'overview' };
  if (p.startsWith('/admin/')) {
    const sub = p.slice('/admin/'.length);
    if (ADMIN_SUBSECTIONS.has(sub)) {
      return { name: 'admin', subSection: sub };
    }
    return { name: 'admin', subSection: 'overview' };
  }
  return null;
}

export default function App({ onSignedOut }: { onSignedOut?: () => void } = {}) {
  // Auth & User state
  const [authReady, setAuthReady] = useState(false);
  const [authLoading, setAuthLoading] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [authError, setAuthError] = useState<{ code: string; message: string } | null>(null);

  // Navigation
  const [view, setView] = useState<AppView>(() => {
    if (typeof window !== 'undefined') {
      const matched = parsePathnameToView(window.location.pathname);
      if (matched) return matched;
    }
    return { name: 'tab', tab: 'home' };
  });
  const [viewHistory, setViewHistory] = useState<AppView[]>([]);

  // Catalog & Platform config
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<MediaItem[]>([]);
  const [catalogStats, setCatalogStats] = useState<CatalogStatsSnapshot | null>(null);
  const [fullCatalogLoaded, setFullCatalogLoaded] = useState(false);
  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [externalSources, setExternalSources] = useState<ExternalSource[]>([]);
  const [homepageConfig, setHomepageConfig] = useState<HomepageConfig>({
    featuredIds: [],
    enabledSections: DEFAULT_HOMEPAGE_SECTIONS,
    radioactiveEvent: false,
  });

  // Premium & Entitlement state
  const [premiumTiers, setPremiumTiers] = useState<PremiumTier[]>([]);
  const [userEntitlement, setUserEntitlement] = useState<UserEntitlement | null>(null);
  const [unlockTierModal, setUnlockTierModal] = useState<PremiumTier | null>(null);

  // User library & history
  const [libraryEntries, setLibraryEntries] = useState<UserLibraryEntry[]>([]);
  const [searchHistory, setSearchHistory] = useState<SearchHistoryEntry[]>([]);

  // Jellyfin integration
  const [jellyfinConfig, setJellyfinConfig] = useState<JellyfinConfig | null>(null);
  const [jellyfinSession, setJellyfinSession] = useState<JellyfinSession | null>(null);
  const [jellyfinItems, setJellyfinItems] = useState<MediaItem[]>([]);

  // Homepage search & filters
  const [topPill, setTopPill] = useState<TopFilterPill>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSearchQuery, setActiveSearchQuery] = useState('');
  const [homeVisibleCount, setHomeVisibleCount] = useState(48);
  const [aiSearching, setAiSearching] = useState(false);
  const [aiSearchResult, setAiSearchResult] = useState<{
    matchedIds: string[];
    interpretation: string;
  } | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);

  // AI Recommendations
  const [aiRecommendedIds, setAiRecommendedIds] = useState<string[]>([]);
  const [aiRecommendNote, setAiRecommendNote] = useState<string>('');
  const [aiRecommendLoading, setAiRecommendLoading] = useState(false);

  // Global Background Music Queue
  const [audioQueue, setAudioQueue] = useState<MediaItem[]>([]);
  const [audioIndex, setAudioIndex] = useState(0);
  const [audioStartSeconds, setAudioStartSeconds] = useState(0);

  // Credits & Aggregator Notice Popup (auto-shown only on first visit)
  const CREDITS_POPUP_SEEN_KEY = 'ait_credits_popup_seen_v1';
  const [showCreditsPopup, setShowCreditsPopup] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    try {
      return window.localStorage.getItem(CREDITS_POPUP_SEEN_KEY) !== '1';
    } catch {
      return true;
    }
  });

  const isAdmin = isVerifiedAdminEmail(user);

  const refreshPremiumState = useCallback(async () => {
    try {
      const [tiers, entData] = await Promise.all([
        fetchPremiumTiers(false),
        auth.currentUser ? fetchUserEntitlement() : Promise.resolve(null),
      ]);
      setPremiumTiers(tiers);
      setUserEntitlement(entData?.entitlement ?? null);
    } catch {
      // ignore transient fetch errors
    }
  }, []);

  const getMediaLock = useCallback(
    (item: MediaItem): { locked: boolean; badge?: string; requiredTier?: PremiumTier } => {
      if (isAdmin) return { locked: false };
      const res = checkMediaAccess(item, userEntitlement, premiumTiers);
      return {
        locked: res.locked,
        badge: res.requiredTier?.badge,
        requiredTier: res.requiredTier,
      };
    },
    [isAdmin, userEntitlement, premiumTiers]
  );

  // Combined catalog (bundled 5,000+ catalog + Firestore overrides + synced Jellyfin items), deduplicated per category
  const combinedCatalog = useMemo(() => {
    const raw = jellyfinItems.length === 0 ? catalog : [...catalog, ...jellyfinItems];
    const seenImdb = new Map<string, number>();
    const seenTmdb = new Map<string, number>();
    const seenTitleCat = new Map<string, number>();
    const result: MediaItem[] = [];

    const itemRichness = (m: MediaItem) =>
      (m.createdBy !== 'system' ? 10 : 0) +
      (m.tmdbId ? 4 : 0) +
      (m.imdbId ? 3 : 0) +
      (m.thumbnailUrl ? 2 : 0) +
      (m.description ? 1 : 0);

    for (const item of raw) {
      const imdb = (item.imdbId || '').trim().toLowerCase();
      const imdbKey = imdb ? `${item.category}:${imdb}` : '';
      const tmdb = item.tmdbId || 0;
      const tmdbKey = tmdb ? `${item.category}:${tmdb}` : '';
      const titleKey = `${item.category}:${normalizeMediaTitleKey(item.title)}`;

      const hasIdentityConflict = (candidateIdx: number): boolean => {
        const existing = result[candidateIdx];
        if (!existing) return false;
        const exAnilist = existing.anilistId || 0;
        const exMal = existing.malId || 0;
        const curAnilist = item.anilistId || 0;
        const curMal = item.malId || 0;
        if (curAnilist && exAnilist && curAnilist !== exAnilist) return true;
        if (curMal && exMal && curMal !== exMal) return true;
        if (
          item.category === 'anime' &&
          item.id !== existing.id &&
          item.createdBy === 'system' &&
          existing.createdBy === 'system'
        ) {
          return true;
        }
        return false;
      };

      let matchIdx: number | undefined;
      if (imdbKey && seenImdb.has(imdbKey)) {
        const candidateIdx = seenImdb.get(imdbKey)!;
        if (!hasIdentityConflict(candidateIdx)) {
          matchIdx = candidateIdx;
        }
      }
      if (matchIdx === undefined && tmdbKey && seenTmdb.has(tmdbKey)) {
        const candidateIdx = seenTmdb.get(tmdbKey)!;
        if (!hasIdentityConflict(candidateIdx)) {
          matchIdx = candidateIdx;
        }
      }
      if (matchIdx === undefined && titleKey && seenTitleCat.has(titleKey)) {
        const candidateIdx = seenTitleCat.get(titleKey)!;
        const existing = result[candidateIdx];
        const exImdb = (existing.imdbId || '').trim().toLowerCase();
        const exTmdb = existing.tmdbId || 0;
        const idsConflict =
          (imdb && exImdb && imdb !== exImdb) ||
          (tmdb && exTmdb && tmdb !== exTmdb) ||
          hasIdentityConflict(candidateIdx);
        if (!idsConflict) {
          matchIdx = candidateIdx;
        }
      }

      if (matchIdx !== undefined) {
        if (itemRichness(item) > itemRichness(result[matchIdx])) {
          result[matchIdx] = item;
          if (imdbKey) seenImdb.set(imdbKey, matchIdx);
          if (tmdbKey) seenTmdb.set(tmdbKey, matchIdx);
        }
        continue;
      }

      const idx = result.length;
      result.push(item);
      if (imdbKey) seenImdb.set(imdbKey, idx);
      if (tmdbKey) seenTmdb.set(tmdbKey, idx);
      if (titleKey && !seenTitleCat.has(titleKey)) seenTitleCat.set(titleKey, idx);
    }
    return result;
  }, [catalog, jellyfinItems]);

  const libraryMap = useMemo(() => {
    const map: Record<string, UserLibraryEntry> = {};
    for (const entry of libraryEntries) {
      map[entry.mediaId] = entry;
    }
    return map;
  }, [libraryEntries]);

  const loadCatalogData = useCallback(async (force = false) => {
    setLoadingCatalog(true);
    setCatalogError(null);
    const bundled = getBundledCatalogItems();
    const statsPromise = fetchCatalogStatsAsync(force)
      .then((stats) => {
        if (stats) setCatalogStats(stats);
        return stats;
      })
      .catch(() => null);

    try {
      const [mediaList, cats, hpConfig, stats] = await Promise.all([
        fetchAllMedia(6000, force).catch(() => [] as MediaItem[]),
        fetchCategories().catch(() => [] as CategoryItem[]),
        fetchHomepageConfig().catch(() => ({
          featuredIds: [],
          enabledSections: DEFAULT_HOMEPAGE_SECTIONS,
        })),
        statsPromise,
      ]);
      setCatalog(mergeCatalogWithFirestore(bundled, mediaList));
      setCategories(cats);
      setHomepageConfig(hpConfig);
      if (isVerifiedAdminEmail(auth.currentUser)) {
        const sources = await fetchExternalSources().catch(() => []);
        setExternalSources(sources);
      } else {
        setExternalSources([]);
      }
      setLoadingCatalog(false);

      // Hydrate full catalog (compressed transfer + Cache API local reuse) after initial paint
      void loadFullCatalogAsync(stats?.catalogUrl, stats?.mtimeMs).then((fullList) => {
        if (fullList.length > bundled.length) {
          setCatalog(mergeCatalogWithFirestore(fullList, mediaList));
          setFullCatalogLoaded(true);
        }
      });
    } catch (err) {
      setCatalog(bundled);
      setCatalogError(
        err instanceof Error ? err.message : 'Unable to load media catalog.'
      );
      setLoadingCatalog(false);
    }
  }, []);

  const loadUserData = useCallback(async (currentUser: User) => {
    try {
      const [prof, lib, hist, jf] = await Promise.all([
        ensureUserProfile(currentUser),
        fetchUserLibrary(currentUser.uid),
        fetchSearchHistory(currentUser.uid),
        fetchJellyfinConfig(currentUser.uid),
      ]);
      setProfile(prof);
      setLibraryEntries(lib);
      setSearchHistory(hist);
      setJellyfinConfig(jf);
      if (isVerifiedAdminEmail(currentUser)) {
        const sources = await fetchExternalSources();
        setExternalSources(sources);
      } else {
        setExternalSources([]);
      }
    } catch (err) {
      console.error('Failed loading user data:', err);
      const raw = err instanceof Error ? err.message : String(err);
      try {
        const parsed = JSON.parse(raw) as { error?: string };
        setAuthError({
          code: 'firestore/user-data',
          message: parsed?.error ? `Signed in, but failed to load profile: ${parsed.error}` : raw,
        });
      } catch {
        setAuthError({ code: 'firestore/user-data', message: raw });
      }
    }
  }, []);

  useEffect(() => {
    void loadCatalogData(false);
  }, [loadCatalogData]);

  // Real-time global config listener so Admin toggles (like Radioactive Event) sync immediately across every device
  useEffect(() => {
    const unsubscribe = subscribeToHomepageConfig(
      (cfg) => {
        setHomepageConfig(cfg);
      },
      (err) => {
        console.warn('Global homepage config sync paused:', err.message);
      }
    );
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    void getRedirectResult(auth).catch((err) => {
      setAuthError(formatAuthError(err));
    });

    let prevAuthUid: string | null = null;
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      if (firebaseUser && !isAllowedAuthSession(firebaseUser)) {
        prevAuthUid = null;
        void signOut(auth);
        void logoutLicenseSession();
        setUser(null);
        setAuthReady(true);
        setAuthError({
          code: 'auth/email-signin-disabled',
          message:
            'Email sign-in is disabled for non-admin accounts. Please use Continue with Google.',
        });
        setProfile(null);
        setLibraryEntries([]);
        setSearchHistory([]);
        setJellyfinConfig(null);
        setExternalSources([]);
        setUserEntitlement(null);
        setAudioQueue([]);
        setAudioIndex(0);
        void fetch('/api/player/revoke', { method: 'POST', credentials: 'include' }).catch(() => {});
        void refreshPremiumState();
        onSignedOut?.();
        return;
      }

      setUser(firebaseUser);
      setAuthReady(true);
      if (firebaseUser) {
        prevAuthUid = firebaseUser.uid;
        setAuthError(null);
        void loadUserData(firebaseUser);
      } else {
        const hadUser = Boolean(prevAuthUid);
        prevAuthUid = null;
        setProfile(null);
        setLibraryEntries([]);
        setSearchHistory([]);
        setJellyfinConfig(null);
        setExternalSources([]);
        setUserEntitlement(null);
        setAudioQueue([]);
        setAudioIndex(0);
        if (hadUser) {
          void fetch('/api/player/revoke', { method: 'POST', credentials: 'include' }).catch(() => {});
        }
      }
      void refreshPremiumState();
    });
    return unsub;
  }, [loadUserData, refreshPremiumState]);

  useEffect(() => {
    const handlePopState = () => {
      if (typeof window === 'undefined') return;
      const matched = parsePathnameToView(window.location.pathname);
      if (matched) {
        setView(matched);
      } else {
        setView((prev) =>
          prev.name === 'privacy' ||
          prev.name === 'terms' ||
          prev.name === 'admin' ||
          (prev.name === 'tab' && prev.tab === 'premium')
            ? { name: 'tab', tab: 'home' }
            : prev
        );
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const syncUrlForView = (targetView: AppView) => {
    if (typeof window === 'undefined') return;
    if (targetView.name === 'privacy') {
      if (window.location.pathname !== '/privacy') {
        window.history.pushState({ view: 'privacy' }, '', '/privacy');
      }
    } else if (targetView.name === 'terms') {
      if (window.location.pathname !== '/terms') {
        window.history.pushState({ view: 'terms' }, '', '/terms');
      }
    } else if (targetView.name === 'tab' && targetView.tab === 'premium') {
      if (window.location.pathname !== '/premium') {
        window.history.pushState({ view: 'premium' }, '', '/premium');
      }
    } else if (targetView.name === 'admin') {
      const sub = targetView.subSection && ADMIN_SUBSECTIONS.has(targetView.subSection)
        ? targetView.subSection
        : 'overview';
      const targetPath = sub === 'overview' ? '/admin' : `/admin/${sub}`;
      if (window.location.pathname !== targetPath) {
        window.history.pushState({ view: 'admin', subSection: sub }, '', targetPath);
      }
    } else if (
      window.location.pathname === '/privacy' ||
      window.location.pathname === '/terms' ||
      window.location.pathname === '/premium' ||
      window.location.pathname === '/admin' ||
      window.location.pathname.startsWith('/admin/')
    ) {
      window.history.pushState(null, '', '/');
    }
  };

  const navigateTo = useCallback((nextView: AppView) => {
    setView((prev) => {
      setViewHistory((hist) => [...hist.slice(-15), prev]);
      return nextView;
    });
    syncUrlForView(nextView);
    window.scrollTo({ top: 0 });
  }, []);

  const navigateBack = useCallback(() => {
    setViewHistory((hist) => {
      if (hist.length === 0) {
        const homeView: AppView = { name: 'tab', tab: 'home' };
        syncUrlForView(homeView);
        setView(homeView);
        return [];
      }
      const prev = hist[hist.length - 1];
      syncUrlForView(prev);
      setView(prev);
      return hist.slice(0, -1);
    });
  }, []);

  const switchTab = useCallback((tab: ActiveTab) => {
    setViewHistory([]);
    const nextView: AppView = { name: 'tab', tab };
    syncUrlForView(nextView);
    setView(nextView);
    window.scrollTo({ top: 0 });
  }, []);

  const handleSignIn = async () => {
    if (authLoading) return;
    setAuthError(null);
    setAuthLoading(true);
    try {
      await signInWithPopup(auth, googleProvider, popupResolver);
    } catch (err) {
      const formatted = formatAuthError(err);
      const isFramed = typeof window !== 'undefined' && window.self !== window.top;
      if (
        !isFramed &&
        (formatted.code === 'auth/popup-blocked' ||
          formatted.code === 'auth/operation-not-supported-in-this-environment')
      ) {
        try {
          await signInWithRedirect(auth, googleProvider, popupResolver);
          return;
        } catch (redirectErr) {
          setAuthError(formatAuthError(redirectErr));
          return;
        }
      }
      setAuthError(formatted);
    } finally {
      setAuthLoading(false);
    }
  };

  const handleSignOut = async () => {
    setAudioQueue([]);
    setAudioIndex(0);
    await fetch('/api/player/revoke', { method: 'POST', credentials: 'include' }).catch(() => {});
    await logoutLicenseSession();
    await signOut(auth);
    switchTab('home');
    onSignedOut?.();
  };

  const handleToggleBookmark = async (item: MediaItem) => {
    if (!user) {
      await handleSignIn();
      return;
    }
    const existing = libraryMap[item.id];
    await upsertUserLibraryEntry(user.uid, item, existing, {
      bookmarked: !(existing?.bookmarked ?? false),
    });
    setLibraryEntries(await fetchUserLibrary(user.uid));
  };

  const handleToggleFavorite = async (item: MediaItem) => {
    if (!user) {
      await handleSignIn();
      return;
    }
    const existing = libraryMap[item.id];
    await upsertUserLibraryEntry(user.uid, item, existing, {
      favorited: !(existing?.favorited ?? false),
    });
    setLibraryEntries(await fetchUserLibrary(user.uid));
  };

  const handleSaveProgress = useCallback(
    async (
      item: MediaItem,
      progressSeconds: number,
      durationSeconds: number,
      episodeId: string,
      lastPage = 0
    ) => {
      if (!user) return;
      const existing = libraryMap[item.id];
      const percent =
        lastPage > 0
          ? Math.min(100, lastPage * 10)
          : durationSeconds > 0
          ? Math.min(100, (progressSeconds / durationSeconds) * 100)
          : existing?.progressPercent || 0;
      const completed = durationSeconds > 0 && progressSeconds >= durationSeconds - 5;

      await upsertUserLibraryEntry(user.uid, item, existing, {
        progressSeconds,
        durationSeconds,
        progressPercent: percent,
        lastEpisodeId: episodeId,
        lastPage: lastPage || existing?.lastPage || 0,
        completed,
        markWatched: true,
      });
      setLibraryEntries(await fetchUserLibrary(user.uid));
    },
    [user, libraryMap]
  );

  const handleOpenPlayer = (mediaId: string, episodeId?: string) => {
    if (!user) {
      void handleSignIn();
      navigateTo({ name: 'player', mediaId, episodeId });
      return;
    }
    const item = combinedCatalog.find((m) => m.id === mediaId);
    if (item && user) {
      void incrementMediaViewCount(item.id);
      void upsertUserLibraryEntry(user.uid, item, libraryMap[item.id], {
        markWatched: true,
      }).then(async () => {
        setLibraryEntries(await fetchUserLibrary(user.uid));
      });
    }
    navigateTo({ name: 'player', mediaId, episodeId });
  };

  const handleStartAudioTrack = useCallback(
    (item: MediaItem, startAtSeconds = 0) => {
      if (!auth.currentUser) {
        void handleSignIn();
        return;
      }
      setAudioStartSeconds(startAtSeconds);
      setAudioQueue((prev) => {
        const existingIdx = prev.findIndex((t) => t.id === item.id && t.title === item.title);
        if (existingIdx !== -1) {
          setAudioIndex(existingIdx);
          return prev;
        }
        const next = [...prev, item];
        setAudioIndex(next.length - 1);
        return next;
      });
    },
    []
  );

  const handleAddToQueue = (item: MediaItem) => {
    if (!user) {
      void handleSignIn();
      return;
    }
    setAudioQueue((prev) => {
      if (prev.some((t) => t.id === item.id)) return prev;
      return [...prev, item];
    });
  };

  const handleSubmitSearch = async (q: string) => {
    const clean = q.trim();
    setHomeVisibleCount(48);
    setActiveSearchQuery(clean);
    setAiSearchResult(null);
    setAiError(null);
    if (clean && user) {
      await addSearchHistory(user.uid, clean, topPill);
      setSearchHistory(await fetchSearchHistory(user.uid));
    }
  };

  const handleAiSearch = async (q: string) => {
    const clean = q.trim();
    if (!clean) return;
    setHomeVisibleCount(48);
    setAiSearching(true);
    setAiError(null);
    setActiveSearchQuery(clean);
    try {
      if (user) {
        await addSearchHistory(user.uid, clean, topPill);
        setSearchHistory(await fetchSearchHistory(user.uid));
      }
      const res = await aiSearchCatalog(NVIDIA_AI_CONFIG, clean, combinedCatalog);
      setAiSearchResult({
        matchedIds: res.matchedIds,
        interpretation: res.interpretation,
      });
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI search failed.');
      setAiSearchResult(null);
    } finally {
      setAiSearching(false);
    }
  };

  const handleTriggerAiRecommendations = async () => {
    setAiRecommendLoading(true);
    setAiError(null);
    try {
      const historyTitles = libraryEntries
        .slice(0, 10)
        .map((e) => e.mediaTitle)
        .filter(Boolean);
      const res = await aiRecommendMedia(NVIDIA_AI_CONFIG, historyTitles, combinedCatalog);
      setAiRecommendedIds(res.recommendedIds);
      setAiRecommendNote(res.rationale);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Unable to generate AI recommendations.');
    } finally {
      setAiRecommendLoading(false);
    }
  };

  // Filtered catalog for Homepage grid
  const filteredCatalog = useMemo(() => {
    if (aiSearchResult) {
      const byId = new Map(combinedCatalog.map((m) => [m.id, m]));
      return aiSearchResult.matchedIds
        .map((id) => byId.get(id))
        .filter((m): m is MediaItem => Boolean(m))
        .filter((m) => matchesTopPill(m.category, topPill));
    }

    const q = activeSearchQuery.trim().toLowerCase();
    const genreAliases: Record<string, string[]> = {
      funny: ['comedy', 'parody', 'sitcom'],
      scary: ['horror', 'thriller'],
      spooky: ['horror'],
      cartoon: ['animation'],
      animated: ['animation'],
      love: ['romance'],
      space: ['sci-fi', 'science fiction'],
      scifi: ['sci-fi', 'science fiction'],
      fight: ['action'],
    };
    const aliasMatches = genreAliases[q] || [];
    return combinedCatalog.filter((item) => {
      if (!matchesTopPill(item.category, topPill)) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.authorOrCreator.toLowerCase().includes(q) ||
        item.genres.some((g) => {
          const gl = g.toLowerCase();
          return gl.includes(q) || aliasMatches.some((alias) => gl.includes(alias));
        })
      );
    });
  }, [combinedCatalog, topPill, activeSearchQuery, aiSearchResult]);

  // Derived homepage sections (hidden automatically if empty)
  const sectionsMap = useMemo(() => {
    const enabled = new Set(homepageConfig.enabledSections || DEFAULT_HOMEPAGE_SECTIONS);
    const featured = combinedCatalog.filter(
      (m) => m.featured || homepageConfig.featuredIds?.includes(m.id)
    );
    const continueWatching = libraryEntries
      .filter((e) => e.progressPercent > 0 && !e.completed)
      .map((e) => combinedCatalog.find((m) => m.id === e.mediaId))
      .filter((m): m is MediaItem => Boolean(m));
    const recentlyAdded = [...combinedCatalog].slice(0, 8);
    const trending = [...combinedCatalog]
      .filter((m) => (m.viewCount || 0) > 0)
      .sort((a, b) => (b.viewCount || 0) - (a.viewCount || 0))
      .slice(0, 8);
    const recommended = aiRecommendedIds
      .map((id) => combinedCatalog.find((m) => m.id === id))
      .filter((m): m is MediaItem => Boolean(m));

    const byCategory = (cat: MediaCategory) =>
      combinedCatalog.filter((m) => m.category === cat).slice(0, 8);

    const list: { key: string; title: string; items: MediaItem[]; onMore?: () => void }[] = [
      { key: 'featured', title: 'Featured', items: featured },
      { key: 'continue_watching', title: 'Continue Watching', items: continueWatching },
      { key: 'recently_added', title: 'Recently Added', items: recentlyAdded },
      { key: 'trending', title: 'Trending', items: trending },
      { key: 'recommended', title: 'Recommended for You', items: recommended },
      {
        key: 'movie',
        title: 'Movies',
        items: byCategory('movie'),
        onMore: () => navigateTo({ name: 'category', category: 'movie' }),
      },
      {
        key: 'tv_show',
        title: 'TV Shows',
        items: byCategory('tv_show'),
        onMore: () => navigateTo({ name: 'category', category: 'tv_show' }),
      },
      {
        key: 'anime',
        title: 'Anime',
        items: byCategory('anime'),
        onMore: () => navigateTo({ name: 'category', category: 'anime' }),
      },
      {
        key: 'music',
        title: 'Music',
        items: byCategory('music'),
        onMore: () => navigateTo({ name: 'category', category: 'music' }),
      },
      {
        key: 'course',
        title: 'Courses',
        items: byCategory('course'),
        onMore: () => navigateTo({ name: 'category', category: 'course' }),
      },
      {
        key: 'pdf',
        title: 'PDFs',
        items: byCategory('pdf'),
        onMore: () => navigateTo({ name: 'category', category: 'pdf' }),
      },
    ];

    return list.filter((s) => enabled.has(s.key) && s.items.length > 0);
  }, [combinedCatalog, homepageConfig, libraryEntries, aiRecommendedIds, navigateTo]);

  const categoryCounts = useMemo(() => {
    const counts = {
      videos: 0,
      movie: 0,
      tv_show: 0,
      anime: 0,
      music: 0,
      course: 0,
      pdf: 0,
    };
    for (const item of combinedCatalog) {
      counts[item.category] += 1;
      if (item.category === 'movie' || item.category === 'tv_show' || item.category === 'anime') {
        counts.videos += 1;
      }
    }
    return counts;
  }, [combinedCatalog]);

  // Reflect true live catalog counts dynamically from /api/catalog/stats while hydrating full catalog
  const displayCategoryCounts = useMemo(() => {
    if (fullCatalogLoaded || !catalogStats) return categoryCounts;
    const movie = Math.max(categoryCounts.movie, catalogStats.counts.movie || 0);
    const tv_show = Math.max(categoryCounts.tv_show, catalogStats.counts.tv_show || 0);
    const anime = Math.max(categoryCounts.anime, catalogStats.counts.anime || 0);
    const music = Math.max(categoryCounts.music, catalogStats.counts.music || 0);
    const course = Math.max(categoryCounts.course, catalogStats.counts.course || 0);
    const pdf = Math.max(categoryCounts.pdf, catalogStats.counts.pdf || 0);
    return {
      videos: movie + tv_show + anime,
      movie,
      tv_show,
      anime,
      music,
      course,
      pdf,
    };
  }, [categoryCounts, catalogStats, fullCatalogLoaded]);

  const activeTab: ActiveTab | null = view.name === 'tab' ? view.tab : null;

  const renderMainContent = () => {
    if (view.name === 'privacy' || view.name === 'terms') {
      return (
        <LegalView
          page={view.name}
          onNavigate={(target) => navigateTo({ name: target })}
          onBack={navigateBack}
        />
      );
    }

    if (view.name === 'admin') {
      return (
        <AdminPanelView
          user={user}
          catalog={catalog}
          categories={categories}
          externalSources={externalSources}
          homepageConfig={homepageConfig}
          aiConfig={NVIDIA_AI_CONFIG}
          omdbConfig={OMDB_API_CONFIG}
          expectedCounts={displayCategoryCounts}
          fullCatalogLoaded={fullCatalogLoaded}
          initialSection={view.subSection}
          onBack={navigateBack}
          onRefreshData={() => loadCatalogData(true)}
        />
      );
    }

    if (view.name === 'category') {
      return (
        <CategoryBrowseView
          category={view.category}
          initialGenre={view.initialGenre}
          catalog={combinedCatalog}
          categories={categories}
          libraryMap={libraryMap}
          totalCount={displayCategoryCounts[view.category]}
          expectedCounts={displayCategoryCounts}
          onBack={navigateBack}
          onSelectMedia={(id) => navigateTo({ name: 'detail', mediaId: id })}
          onToggleBookmark={handleToggleBookmark}
          getMediaLock={getMediaLock}
        />
      );
    }

    if (view.name === 'detail') {
      const found = combinedCatalog.find((m) => m.id === view.mediaId);
      if (!found) {
        return (
          <div className="border border-neutral-800 rounded-2xl p-8 text-center space-y-3">
            <p className="text-sm text-neutral-400">Media item not found.</p>
            <button
              type="button"
              onClick={navigateBack}
              className="h-10 px-5 rounded-full bg-white text-black text-xs font-medium"
            >
              Go back
            </button>
          </div>
        );
      }
      const lockInfo = getMediaLock(found);
      return (
        <MediaDetailView
          item={found}
          catalog={combinedCatalog}
          libraryEntry={libraryMap[found.id]}
          isSignedIn={Boolean(user)}
          onSignIn={() => void handleSignIn()}
          onBack={navigateBack}
          onPlay={handleOpenPlayer}
          onSelectRelated={(id) => navigateTo({ name: 'detail', mediaId: id })}
          onToggleBookmark={handleToggleBookmark}
          onToggleFavorite={handleToggleFavorite}
          onAddToQueue={handleAddToQueue}
          isLocked={lockInfo.locked}
          requiredTier={lockInfo.requiredTier}
          onUnlockTier={(tier) => {
            if (!user) {
              void handleSignIn();
            } else {
              setUnlockTierModal(tier);
            }
          }}
        />
      );
    }

    if (view.name === 'player') {
      const found = combinedCatalog.find((m) => m.id === view.mediaId);
      if (!found) {
        return (
          <div className="border border-neutral-800 rounded-2xl p-8 text-center space-y-3">
            <p className="text-sm text-neutral-400">Media source unavailable.</p>
            <button
              type="button"
              onClick={navigateBack}
              className="h-10 px-5 rounded-full bg-white text-black text-xs font-medium"
            >
              Go back
            </button>
          </div>
        );
      }
      return (
        <MediaPlayerView
          item={found}
          initialEpisodeId={view.episodeId}
          libraryEntry={libraryMap[found.id]}
          preferences={profile?.preferences || DEFAULT_PREFERENCES}
          isSignedIn={Boolean(user)}
          authReady={authReady}
          userUid={user?.uid || ''}
          onSignIn={() => void handleSignIn()}
          onBack={navigateBack}
          onSaveProgress={(item, prog, dur, epId, page) => {
            void handleSaveProgress(item, prog, dur, epId, page);
          }}
          onStartAudioTrack={handleStartAudioTrack}
          onSelectEpisode={(epId) =>
            setView({ name: 'player', mediaId: found.id, episodeId: epId })
          }
          onOpenPremium={() => switchTab('premium')}
        />
      );
    }

    if (view.tab === 'explore') {
      const allCats: { key: MediaCategory; label: string; icon: React.ReactNode }[] = [
        { key: 'movie', label: 'Movies', icon: <Film className="w-5 h-5" strokeWidth={1.5} /> },
        { key: 'tv_show', label: 'TV Shows', icon: <Tv className="w-5 h-5" strokeWidth={1.5} /> },
        { key: 'anime', label: 'Anime', icon: <Tv className="w-5 h-5" strokeWidth={1.5} /> },
        { key: 'music', label: 'Music', icon: <Music className="w-5 h-5" strokeWidth={1.5} /> },
        {
          key: 'course',
          label: 'Courses',
          icon: <GraduationCap className="w-5 h-5" strokeWidth={1.5} />,
        },
        { key: 'pdf', label: 'PDFs', icon: <BookOpen className="w-5 h-5" strokeWidth={1.5} /> },
      ];

      return (
        <div className="space-y-8">
          <div className="space-y-4">
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-white">
              Explore
            </h1>
            <SearchBar
              query={searchQuery}
              onQueryChange={(val) => {
                setSearchQuery(val);
                if (!val.trim()) {
                  setActiveSearchQuery('');
                  setAiSearchResult(null);
                }
              }}
              onSubmitSearch={handleSubmitSearch}
              onAiSearch={handleAiSearch}
              aiSearching={aiSearching}
              catalog={combinedCatalog}
              searchHistory={searchHistory}
              onDeleteHistory={async (id) => {
                if (!user) return;
                await deleteSearchHistoryEntry(user.uid, id);
                setSearchHistory(await fetchSearchHistory(user.uid));
              }}
              onSelectMedia={(id) => navigateTo({ name: 'detail', mediaId: id })}
            />
          </div>

          {/* All 6 Media Categories */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {allCats.map((c) => (
              <button
                key={c.key}
                type="button"
                onClick={() => navigateTo({ name: 'category', category: c.key })}
                className="border border-neutral-800 rounded-2xl p-4 text-left hover:border-neutral-600 transition-colors flex flex-col justify-between min-h-[104px]"
              >
                <div className="text-neutral-300">{c.icon}</div>
                <div className="mt-4">
                  <div className="text-sm font-medium text-white">{c.label}</div>
                  <div className="text-xs text-neutral-500 font-mono-tabular" title={displayCategoryCounts[c.key].toLocaleString()}>
                    {formatCompactNumber(displayCategoryCounts[c.key])} {displayCategoryCounts[c.key] === 1 ? 'item' : 'items'}
                  </div>
                </div>
              </button>
            ))}
          </div>

          {/* Browse by Genre (Auto-populated from catalog) */}
          {(() => {
            const genreSet = new Set<string>();
            combinedCatalog.forEach((m) => m.genres.forEach((g) => genreSet.add(g)));
            const activeGenres = Array.from(genreSet).sort((a, b) => a.localeCompare(b));
            if (activeGenres.length === 0) return null;
            return (
              <section className="space-y-2.5">
                <h2 className="text-sm font-medium text-neutral-400">Browse by Genre</h2>
                <div className="flex flex-wrap gap-2">
                  {activeGenres.map((genre) => (
                    <button
                      key={genre}
                      type="button"
                      onClick={() =>
                        navigateTo({ name: 'category', category: 'videos', initialGenre: genre })
                      }
                      className="px-3.5 py-1.5 rounded-full border border-neutral-800 text-xs text-neutral-200 hover:border-white hover:text-white transition-colors"
                    >
                      {genre}
                    </button>
                  ))}
                </div>
              </section>
            );
          })()}

          {/* AI Recommendations trigger */}
          {combinedCatalog.length > 0 && (
            <div className="border border-neutral-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h2 className="text-sm font-medium text-white">AI Discovery</h2>
                <p className="text-xs text-neutral-400 mt-1">
                  {aiRecommendNote ||
                    'Generate personalized recommendations from your catalog and watch history via NVIDIA AI.'}
                </p>
              </div>
              <button
                type="button"
                disabled={aiRecommendLoading}
                onClick={handleTriggerAiRecommendations}
                className="h-10 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 disabled:opacity-50 flex items-center gap-1.5 shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{aiRecommendLoading ? 'Analyzing...' : 'Recommend for Me'}</span>
              </button>
            </div>
          )}

          {aiError && (
            <div className="border border-neutral-700 rounded-xl px-4 py-3 text-xs text-neutral-200">
              {aiError}
            </div>
          )}

          {aiRecommendedIds.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-base font-semibold text-white">AI Picks</h2>
              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                {aiRecommendedIds
                  .map((id) => combinedCatalog.find((m) => m.id === id))
                  .filter((m): m is MediaItem => Boolean(m))
                  .map((item) => {
                    const lock = getMediaLock(item);
                    return (
                      <MediaCard
                        key={item.id}
                        item={item}
                        libraryEntry={libraryMap[item.id]}
                        onSelect={(id) => navigateTo({ name: 'detail', mediaId: id })}
                        onToggleBookmark={handleToggleBookmark}
                        isLocked={lock.locked}
                        requiredTierBadge={lock.badge}
                      />
                    );
                  })}
              </div>
            </section>
          )}
        </div>
      );
    }

    if (view.tab === 'bookmarks') {
      return (
        <BookmarksView
          user={user}
          catalog={combinedCatalog}
          libraryEntries={libraryEntries}
          onSelectMedia={(id) => navigateTo({ name: 'detail', mediaId: id })}
          onToggleBookmark={handleToggleBookmark}
          onSignIn={handleSignIn}
          authLoading={authLoading}
          getMediaLock={getMediaLock}
        />
      );
    }

    if (view.tab === 'library') {
      return (
        <LibraryView
          user={user}
          catalog={combinedCatalog}
          libraryEntries={libraryEntries}
          jellyfinConfig={jellyfinConfig}
          jellyfinSession={jellyfinSession}
          jellyfinItems={jellyfinItems}
          onSetJellyfinSession={(session, items) => {
            setJellyfinSession(session);
            setJellyfinItems(items);
          }}
          onRefreshJellyfinConfig={async () => {
            if (user) setJellyfinConfig(await fetchJellyfinConfig(user.uid));
          }}
          onSelectMedia={(id) => navigateTo({ name: 'detail', mediaId: id })}
          onToggleBookmark={handleToggleBookmark}
          onSignIn={handleSignIn}
          authLoading={authLoading}
          getMediaLock={getMediaLock}
        />
      );
    }

    if (view.tab === 'premium') {
      return (
        <UserPremiumView
          user={user}
          onSignIn={handleSignIn}
          onBack={() => switchTab('home')}
          onEntitlementChanged={() => void refreshPremiumState()}
        />
      );
    }

    if (view.tab === 'profile') {
      return (
        <ProfileView
          user={user}
          profile={profile}
          onSignIn={handleSignIn}
          onSignOut={handleSignOut}
          onOpenAdmin={() => navigateTo({ name: 'admin' })}
          onProfileUpdated={async () => {
            if (user) await loadUserData(user);
          }}
          authLoading={authLoading}
          onOpenPrivacy={() => navigateTo({ name: 'privacy' })}
          onOpenTerms={() => navigateTo({ name: 'terms' })}
          onOpenPremium={() => switchTab('premium')}
          onOpenCredits={() => setShowCreditsPopup(true)}
          onAdminSignIn={async (email, pass) => {
            await signInWithAdminPassword(email, pass);
          }}
        />
      );
    }

    // --- HOMEPAGE ---
    const exploreCards: {
      key: MediaCategory | 'videos';
      title: string;
      count: number;
      icon: React.ReactNode;
    }[] = [
      {
        key: 'videos',
        title: 'Videos',
        count: displayCategoryCounts.videos,
        icon: <Film className="w-5 h-5" strokeWidth={1.5} />,
      },
      {
        key: 'music',
        title: 'Music',
        count: displayCategoryCounts.music,
        icon: <Music className="w-5 h-5" strokeWidth={1.5} />,
      },
      {
        key: 'pdf',
        title: 'Reading',
        count: displayCategoryCounts.pdf,
        icon: <BookOpen className="w-5 h-5" strokeWidth={1.5} />,
      },
      {
        key: 'course',
        title: 'Learning',
        count: displayCategoryCounts.course,
        icon: <GraduationCap className="w-5 h-5" strokeWidth={1.5} />,
      },
    ];

    const isSearchingOrFiltered = Boolean(activeSearchQuery || aiSearchResult || topPill !== 'all');

    return (
      <div className="space-y-8">
        {/* Heading */}
        <div className="space-y-5">
          <h1 className="text-3xl sm:text-4xl font-semibold tracking-tight text-white">
            Everything, in one place.
          </h1>

          <SearchBar
            query={searchQuery}
            onQueryChange={(val) => {
              setSearchQuery(val);
              if (!val.trim()) {
                setActiveSearchQuery('');
                setAiSearchResult(null);
              }
            }}
            onSubmitSearch={handleSubmitSearch}
            onAiSearch={handleAiSearch}
            aiSearching={aiSearching}
            catalog={combinedCatalog}
            searchHistory={searchHistory}
            onDeleteHistory={async (id) => {
              if (!user) return;
              await deleteSearchHistoryEntry(user.uid, id);
              setSearchHistory(await fetchSearchHistory(user.uid));
            }}
            onSelectMedia={(id) => navigateTo({ name: 'detail', mediaId: id })}
          />

          {/* Minimal Category Pills */}
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
            {TOP_PILLS.map((pill) => (
              <button
                key={pill.key}
                type="button"
                onClick={() => {
                  setTopPill(pill.key);
                  setHomeVisibleCount(48);
                }}
                className={`px-4 py-2 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                  topPill === pill.key
                    ? 'bg-white text-black'
                    : 'bg-black text-neutral-400 border border-neutral-800 hover:text-white'
                }`}
              >
                {pill.label}
              </button>
            ))}
          </div>
        </div>

        {aiError && (
          <div className="border border-neutral-700 rounded-xl px-4 py-3 text-xs text-neutral-200">
            {aiError}
          </div>
        )}
        {aiSearchResult && (
          <div className="border border-neutral-800 rounded-2xl px-4 py-3 flex items-center justify-between gap-3">
            <p className="text-xs text-neutral-300">{aiSearchResult.interpretation}</p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setActiveSearchQuery('');
                setAiSearchResult(null);
              }}
              className="text-xs text-white underline shrink-0"
            >
              Reset
            </button>
          </div>
        )}

        {/* Explore Section (Videos, Music, Reading, Learning) */}
        {!isSearchingOrFiltered && (
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">Explore</h2>
              <button
                type="button"
                onClick={() => switchTab('explore')}
                className="text-xs text-neutral-400 hover:text-white"
              >
                All categories
              </button>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {exploreCards.map((card) => (
                <button
                  key={card.key}
                  type="button"
                  onClick={() => navigateTo({ name: 'category', category: card.key })}
                  className="border border-neutral-800 rounded-2xl p-4 text-left hover:border-neutral-600 transition-colors flex flex-col justify-between min-h-[104px] bg-black"
                >
                  <div className="text-white">{card.icon}</div>
                  <div className="mt-4">
                    <div className="text-sm font-medium text-white">{card.title}</div>
                    <div className="text-xs text-neutral-500 font-mono-tabular" title={card.count.toLocaleString()}>
                      {formatCompactNumber(card.count)} {card.count === 1 ? 'item' : 'items'}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Loading Skeleton */}
        {loadingCatalog ? (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {[1, 2, 3, 4].map((n) => (
              <div key={n} className="space-y-2">
                <div className="aspect-[4/3] rounded-2xl bg-neutral-950 border border-neutral-900 animate-pulse" />
                <div className="h-3.5 w-3/4 rounded bg-neutral-950 animate-pulse" />
              </div>
            ))}
          </div>
        ) : catalogError ? (
          <div className="border border-neutral-800 rounded-2xl p-6 text-center space-y-3">
            <p className="text-sm text-neutral-300">{catalogError}</p>
            <button
              type="button"
              onClick={() => void loadCatalogData(true)}
              className="h-10 px-5 rounded-full bg-white text-black text-xs font-medium"
            >
              Retry
            </button>
          </div>
        ) : combinedCatalog.length === 0 ? (
          <div className="border border-neutral-800 rounded-2xl p-8 text-center space-y-4">
            <h2 className="text-base font-medium text-white">
              {isAdmin ? 'Your Luffi catalog is empty' : 'Catalog is empty'}
            </h2>
            <p className="text-sm text-neutral-400 max-w-md mx-auto">
              {isAdmin
                ? 'Add movies, TV shows, anime, music, courses, or PDFs via the Admin Panel.'
                : 'No titles are available yet. Content will appear here once published.'}
            </p>
            {isAdmin && (
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => navigateTo({ name: 'admin' })}
                  className="h-10 px-5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200"
                >
                  Open Admin Panel
                </button>
              </div>
            )}
          </div>
        ) : isSearchingOrFiltered ? (
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">
                {activeSearchQuery
                  ? `Results for "${activeSearchQuery}"`
                  : categoryPluralLabel(topPill === 'videos' ? 'videos' : topPill === 'music' ? 'music' : topPill === 'courses' ? 'course' : 'pdf')}
              </h2>
              <span className="text-xs text-neutral-500 font-mono-tabular" title={filteredCatalog.length.toLocaleString()}>
                {formatCompactNumber(filteredCatalog.length)}
              </span>
            </div>
            {filteredCatalog.length === 0 ? (
              <div className="border border-neutral-800 rounded-2xl p-8 text-center">
                <p className="text-sm text-neutral-400">No matching media found.</p>
              </div>
            ) : (
              <div className="space-y-6">
                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                  {filteredCatalog.slice(0, homeVisibleCount).map((item) => {
                    const lock = getMediaLock(item);
                    return (
                      <MediaCard
                        key={item.id}
                        item={item}
                        libraryEntry={libraryMap[item.id]}
                        onSelect={(id) => navigateTo({ name: 'detail', mediaId: id })}
                        onToggleBookmark={handleToggleBookmark}
                        isLocked={lock.locked}
                        requiredTierBadge={lock.badge}
                      />
                    );
                  })}
                </div>
                {filteredCatalog.length > homeVisibleCount && (
                  <div className="text-center pt-2">
                    <button
                      type="button"
                      onClick={() => setHomeVisibleCount((c) => c + 48)}
                      className="h-10 px-6 rounded-full border border-neutral-800 text-xs font-medium text-white hover:bg-neutral-900"
                    >
                      Show more ({formatCompactNumber(filteredCatalog.length - homeVisibleCount)} remaining)
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        ) : (
          <div className="space-y-8">
            {/* Conditional Non-Empty Sections */}
            {sectionsMap.map((sec) => (
              <section key={sec.key} className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-base font-semibold text-white">{sec.title}</h2>
                  {sec.onMore && (
                    <button
                      type="button"
                      onClick={sec.onMore}
                      className="text-xs text-neutral-400 hover:text-white"
                    >
                      View all
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                  {sec.items.map((item) => {
                    const lock = getMediaLock(item);
                    return (
                      <MediaCard
                        key={`${sec.key}-${item.id}`}
                        item={item}
                        libraryEntry={libraryMap[item.id]}
                        onSelect={(id) => navigateTo({ name: 'detail', mediaId: id })}
                        onToggleBookmark={handleToggleBookmark}
                        isLocked={lock.locked}
                        requiredTierBadge={lock.badge}
                      />
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    );
  };

  const navItems: { tab: ActiveTab; label: string; icon: React.ReactNode }[] = [
    { tab: 'home', label: 'Home', icon: <Home className="w-5 h-5" strokeWidth={1.75} /> },
    { tab: 'explore', label: 'Explore', icon: <Compass className="w-5 h-5" strokeWidth={1.75} /> },
    { tab: 'bookmarks', label: 'Bookmarks', icon: <Bookmark className="w-5 h-5" strokeWidth={1.75} /> },
    { tab: 'library', label: 'Library', icon: <Library className="w-5 h-5" strokeWidth={1.75} /> },
    { tab: 'premium', label: 'Premium', icon: <Sparkles className="w-5 h-5" strokeWidth={1.75} /> },
    { tab: 'profile', label: 'Profile', icon: <UserIcon className="w-5 h-5" strokeWidth={1.75} /> },
  ];

  const isRadioactiveEvent = Boolean(homepageConfig.radioactiveEvent);

  return (
    <ErrorBoundary>
      <div
        className={`min-h-screen w-full max-w-full overflow-x-clip bg-black text-white flex ${
          isRadioactiveEvent ? 'ait-radioactive-mode' : ''
        }`}
      >
        {/* Desktop Sidebar */}
        <aside className="hidden md:flex flex-col w-56 fixed inset-y-0 left-0 border-r border-neutral-900 bg-black px-4 py-6 z-30">
          <button
            type="button"
            onClick={() => switchTab('home')}
            className="text-left px-3 mb-8 focus-visible:outline-none"
          >
            <span className="text-lg font-semibold tracking-tight text-white">Luffi</span>
          </button>

          <nav className="flex-1 space-y-1">
            {navItems.map((item) => {
              const active = activeTab === item.tab;
              return (
                <button
                  key={item.tab}
                  type="button"
                  onClick={() => switchTab(item.tab)}
                  className={`w-full px-3 h-11 rounded-xl flex items-center gap-3 text-sm transition-colors ${
                    active
                      ? 'bg-neutral-950 text-white font-medium border border-neutral-800'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => setShowCreditsPopup(true)}
              className="w-full px-3 h-11 rounded-xl flex items-center gap-3 text-sm transition-colors text-neutral-400 hover:text-white"
            >
              <Award className="w-5 h-5" strokeWidth={1.75} />
              <span>Credits</span>
            </button>

            {isAdmin && (
              <button
                type="button"
                onClick={() => navigateTo({ name: 'admin' })}
                className={`w-full px-3 h-11 rounded-xl flex items-center gap-3 text-sm transition-colors mt-4 ${
                  view.name === 'admin'
                    ? 'bg-neutral-950 text-white font-medium border border-neutral-800'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                <Shield className="w-5 h-5" strokeWidth={1.75} />
                <span>Admin Panel</span>
              </button>
            )}
          </nav>

          {authReady && !user && (
            <button
              type="button"
              disabled={authLoading}
              onClick={handleSignIn}
              className="h-10 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 disabled:opacity-50 transition-colors"
            >
              {authLoading ? 'Signing in...' : 'Sign in'}
            </button>
          )}

          {/* Desktop Sidebar Aggregator & Legal Links */}
          <div className="pt-4 mt-auto border-t border-neutral-900/80 space-y-2">
            <p className="text-[11px] text-neutral-500 leading-snug">
              Luffi is a stream aggregator. Content is indexed from external providers.
            </p>
            <div className="flex items-center gap-2 text-[11px] text-neutral-400">
              <button
                type="button"
                onClick={() => navigateTo({ name: 'terms' })}
                className={`hover:text-white transition-colors ${
                  view.name === 'terms' ? 'text-white underline' : ''
                }`}
              >
                Terms
              </button>
              <span className="text-neutral-600">·</span>
              <button
                type="button"
                onClick={() => navigateTo({ name: 'privacy' })}
                className={`hover:text-white transition-colors ${
                  view.name === 'privacy' ? 'text-white underline' : ''
                }`}
              >
                Privacy
              </button>
            </div>
          </div>
        </aside>

        {/* Main Content Column */}
        <div className="flex-1 md:pl-56 flex flex-col min-w-0">
          {/* Mobile Compact Top Header */}
          <header className="md:hidden flex items-center justify-between px-4 h-13 border-b border-neutral-900 bg-black sticky top-0 z-20">
            <button
              type="button"
              onClick={() => switchTab('home')}
              className="text-base font-semibold tracking-tight text-white"
            >
              Luffi
            </button>

            <div className="flex items-center gap-2">
              {isAdmin && (
                <button
                  type="button"
                  onClick={() => navigateTo({ name: 'admin' })}
                  className="h-9 px-3 rounded-full border border-neutral-800 text-xs text-white flex items-center gap-1.5"
                >
                  <Shield className="w-3.5 h-3.5" />
                  <span>Admin</span>
                </button>
              )}
              {authReady && !user && (
                <button
                  type="button"
                  disabled={authLoading}
                  onClick={handleSignIn}
                  className="h-9 px-3.5 rounded-full bg-white text-black text-xs font-medium disabled:opacity-50"
                >
                  {authLoading ? 'Signing in...' : 'Sign in'}
                </button>
              )}
            </div>
          </header>

          <main
            className={`flex-1 w-full min-w-0 max-w-5xl mx-auto px-4 sm:px-6 pt-6 ${
              audioQueue.length > 0 ? 'pb-40 md:pb-24' : 'pb-24 md:pb-12'
            }`}
          >
            {authError && (
              <div className="mb-6 border border-neutral-700 rounded-2xl px-4 py-3.5 bg-neutral-950 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <p className="text-xs text-neutral-200 leading-relaxed">{authError.message}</p>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={authLoading}
                    onClick={handleSignIn}
                    className="h-8 px-3.5 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 disabled:opacity-50"
                  >
                    Retry
                  </button>
                  {typeof window !== 'undefined' && window.self !== window.top && (
                    <a
                      href={window.location.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="h-8 px-3.5 rounded-full border border-neutral-700 text-xs text-white hover:bg-neutral-900 inline-flex items-center"
                    >
                      Open in new tab
                    </a>
                  )}
                  <button
                    type="button"
                    onClick={() => setAuthError(null)}
                    className="h-8 px-3 rounded-full text-xs text-neutral-400 hover:text-white"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}
            {renderMainContent()}

            {/* Global Aggregator Disclaimer & Legal Links */}
            {view.name !== 'player' && (
              <footer className="mt-16 pt-8 border-t border-neutral-900 text-xs text-neutral-500 flex flex-col sm:flex-row items-center justify-between gap-4">
                <div className="space-y-1 text-center sm:text-left">
                  <div className="font-medium text-neutral-300">Luffi</div>
                  <div className="text-neutral-500 max-w-md">
                    Unified media indexer & stream aggregator. Media is streamed on demand from external hosts and personal servers without platform file storage.
                  </div>
                </div>
                <div className="flex items-center gap-4 text-xs text-neutral-400 shrink-0">
                  <button
                    type="button"
                    onClick={() => navigateTo({ name: 'terms' })}
                    className="hover:text-white transition-colors"
                  >
                    Terms of Service
                  </button>
                  <span className="text-neutral-700">·</span>
                  <button
                    type="button"
                    onClick={() => navigateTo({ name: 'privacy' })}
                    className="hover:text-white transition-colors"
                  >
                    Privacy Policy
                  </button>
                </div>
              </footer>
            )}
          </main>
        </div>

        {/* Persistent Background Music Player */}
        <MiniAudioPlayer
          queue={audioQueue}
          currentIndex={audioIndex}
          startAtSeconds={audioStartSeconds}
          authReady={authReady}
          userUid={user?.uid || ''}
          onSignIn={() => void handleSignIn()}
          onChangeIndex={(idx) => setAudioIndex(idx)}
          onRemoveFromQueue={(idx) => {
            setAudioQueue((prev) => {
              const next = prev.filter((_, i) => i !== idx);
              if (audioIndex >= next.length) {
                setAudioIndex(Math.max(0, next.length - 1));
              }
              return next;
            });
          }}
          onClearQueue={() => {
            setAudioQueue([]);
            setAudioIndex(0);
          }}
          onSaveProgress={(item, cur, dur) => {
            void handleSaveProgress(item, cur, dur, '', 0);
          }}
        />

        {/* Responsive Mobile Bottom Navigation: Home | Explore | Bookmarks | Library | Premium | Profile */}
        <nav
          aria-label="Bottom Navigation"
          className="md:hidden fixed bottom-0 left-0 right-0 z-40 h-16 bg-black border-t border-neutral-900 grid grid-cols-6 items-center px-1"
        >
          {navItems.map((item) => {
            const active = activeTab === item.tab;
            return (
              <button
                key={item.tab}
                type="button"
                onClick={() => switchTab(item.tab)}
                className={`h-full min-w-0 px-0.5 flex flex-col items-center justify-center gap-1 transition-colors ${
                  active ? 'text-white' : 'text-neutral-500 hover:text-neutral-300'
                }`}
              >
                <span className="[&>svg]:w-[18px] [&>svg]:h-[18px]">{item.icon}</span>
                <span className="text-[9.5px] sm:text-[10px] font-medium tracking-tight truncate max-w-full">
                  {item.label}
                </span>
              </button>
            );
          })}
        </nav>

        {unlockTierModal && (
          <RewardedAdModal
            isOpen={Boolean(unlockTierModal)}
            tier={unlockTierModal}
            onClose={() => setUnlockTierModal(null)}
            onAdCompleted={() => {
              void refreshPremiumState();
            }}
          />
        )}

        <AggregatorWelcomePopup
          isOpen={showCreditsPopup}
          onOpen={() => setShowCreditsPopup(true)}
          onClose={() => {
            setShowCreditsPopup(false);
            try {
              window.localStorage.setItem(CREDITS_POPUP_SEEN_KEY, '1');
            } catch {
              // ignore storage quota errors
            }
          }}
        />

        <RadioactiveEventOverlay active={isRadioactiveEvent} />
      </div>
    </ErrorBoundary>
  );
}
