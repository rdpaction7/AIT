import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Award, Check, ChevronRight, LogOut, Plus, Server, Shield, Trash2, Users } from 'lucide-react';
import type { User } from 'firebase/auth';
import { authenticateJellyfin, fetchJellyfinLibraryItems } from '../services/jellyfinService';
import { isAdminEmail } from '../lib/firebaseAuth';
import {
  clearJellyfinConfig,
  isVerifiedAdminEmail,
  saveJellyfinConfig,
  updateUserProfileSelf,
} from '../services/firestoreService';
import {
  addUserProfile,
  deleteUserProfile,
  fetchUserProfiles,
} from '../services/premiumService';
import { categoryLabel, extractReadableError, formatCompactNumber } from '../lib/validators';
import type {
  JellyfinConfig,
  JellyfinSession,
  MediaCategory,
  MediaItem,
  SubProfile,
  UserLibraryEntry,
  UserPreferences,
  UserProfile,
} from '../types';
import { CustomSelect } from './CustomSelect';
import { MediaCard } from './MediaCard';

function resolveEntryAsMedia(
  entry: UserLibraryEntry,
  catalog: MediaItem[]
): MediaItem {
  const found = catalog.find((m) => m.id === entry.mediaId);
  if (found) return found;
  return {
    id: entry.mediaId,
    title: entry.mediaTitle || 'Saved Item',
    description: '',
    category: (entry.mediaCategory as MediaCategory) || 'movie',
    genres: [],
    releaseYear: null,
    thumbnailUrl: entry.thumbnailUrl || '',
    sourceType: 'direct',
    streamRef: '',
    hasSubtitle: false,
    durationSeconds: entry.durationSeconds || null,
    authorOrCreator: '',
    featured: false,
    viewCount: 0,
    createdBy: '',
  };
}

// --- Bookmarks View ---

interface BookmarksViewProps {
  user: User | null;
  catalog: MediaItem[];
  libraryEntries: UserLibraryEntry[];
  onSelectMedia: (mediaId: string) => void;
  onToggleBookmark: (item: MediaItem) => void;
  onSignIn: () => void;
  authLoading?: boolean;
  getMediaLock?: (item: MediaItem) => { locked: boolean; badge?: string };
}

export const BookmarksView: React.FC<BookmarksViewProps> = ({
  user,
  catalog,
  libraryEntries,
  onSelectMedia,
  onToggleBookmark,
  onSignIn,
  authLoading = false,
  getMediaLock,
}) => {
  const [tab, setTab] = useState<'bookmarks' | 'favorites'>('bookmarks');

  const items = useMemo(() => {
    const filtered = libraryEntries.filter((e) =>
      tab === 'bookmarks' ? e.bookmarked : e.favorited
    );
    return filtered.map((e) => ({
      entry: e,
      item: resolveEntryAsMedia(e, catalog),
    }));
  }, [libraryEntries, catalog, tab]);

  if (!user) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight text-white">Bookmarks</h1>
        <div className="border border-neutral-800 rounded-2xl p-8 text-center space-y-4">
          <p className="text-sm text-neutral-400">
            Sign in to save your watchlist and favorite media across devices.
          </p>
          <button
            type="button"
            disabled={authLoading}
            onClick={onSignIn}
            className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50"
          >
            {authLoading ? 'Signing in...' : 'Sign in with Google'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 min-w-0 w-full">
      <h1 className="text-2xl font-semibold tracking-tight text-white">Bookmarks</h1>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setTab('bookmarks')}
          className={`px-4 py-2 rounded-full text-xs font-medium transition-colors ${
            tab === 'bookmarks'
              ? 'bg-white text-black'
              : 'bg-black text-neutral-400 border border-neutral-800 hover:text-white'
          }`}
        >
          Watchlist
        </button>
        <button
          type="button"
          onClick={() => setTab('favorites')}
          className={`px-4 py-2 rounded-full text-xs font-medium transition-colors ${
            tab === 'favorites'
              ? 'bg-white text-black'
              : 'bg-black text-neutral-400 border border-neutral-800 hover:text-white'
          }`}
        >
          Favorites
        </button>
      </div>

      {items.length === 0 ? (
        <div className="border border-neutral-800 rounded-2xl p-8 text-center">
          <p className="text-sm text-neutral-400">
            {tab === 'bookmarks'
              ? 'No items in your watchlist yet.'
              : 'No favorite items saved yet.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {items.map(({ item, entry }) => {
            const lock = getMediaLock?.(item);
            return (
              <MediaCard
                key={item.id}
                item={item}
                libraryEntry={entry}
                onSelect={onSelectMedia}
                onToggleBookmark={onToggleBookmark}
                isLocked={lock?.locked}
                requiredTierBadge={lock?.badge}
              />
            );
          })}
        </div>
      )}
    </div>
  );
};

// --- Library & Jellyfin View ---

interface LibraryViewProps {
  user: User | null;
  catalog: MediaItem[];
  libraryEntries: UserLibraryEntry[];
  jellyfinConfig: JellyfinConfig | null;
  jellyfinSession: JellyfinSession | null;
  jellyfinItems: MediaItem[];
  onSetJellyfinSession: (session: JellyfinSession | null, items: MediaItem[]) => void;
  onRefreshJellyfinConfig: () => Promise<void>;
  onSelectMedia: (mediaId: string) => void;
  onToggleBookmark: (item: MediaItem) => void;
  onSignIn: () => void;
  authLoading?: boolean;
  getMediaLock?: (item: MediaItem) => { locked: boolean; badge?: string };
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  user,
  catalog,
  libraryEntries,
  jellyfinConfig,
  jellyfinSession,
  jellyfinItems,
  onSetJellyfinSession,
  onRefreshJellyfinConfig,
  onSelectMedia,
  onToggleBookmark,
  onSignIn,
  authLoading = false,
  getMediaLock,
}) => {
  const [subTab, setSubTab] = useState<'continue' | 'history' | 'jellyfin'>('continue');
  const [serverUrl, setServerUrl] = useState(jellyfinConfig?.serverUrl || '');
  const [username, setUsername] = useState(jellyfinConfig?.username || '');
  const [password, setPassword] = useState('');
  const [jfBusy, setJfBusy] = useState(false);
  const [jfError, setJfError] = useState<string | null>(null);
  const [jfStatus, setJfStatus] = useState<string | null>(null);

  const continueWatching = useMemo(() => {
    return libraryEntries
      .filter((e) => e.progressPercent > 0 && !e.completed)
      .map((e) => ({ entry: e, item: resolveEntryAsMedia(e, catalog) }));
  }, [libraryEntries, catalog]);

  const watchHistory = useMemo(() => {
    return libraryEntries
      .filter((e) => Boolean(e.lastWatchedAt) || e.progressSeconds > 0 || e.lastPage > 0)
      .map((e) => ({ entry: e, item: resolveEntryAsMedia(e, catalog) }));
  }, [libraryEntries, catalog]);

  const handleConnectJellyfin = async (e: React.FormEvent) => {
    e.preventDefault();
    setJfError(null);
    setJfStatus(null);
    setJfBusy(true);
    try {
      const session = await authenticateJellyfin(serverUrl, username, password);
      const items = await fetchJellyfinLibraryItems(session);
      onSetJellyfinSession(session, items);
      if (user) {
        await saveJellyfinConfig(user.uid, {
          serverUrl: session.serverUrl,
          username: session.username,
          jellyfinUserId: session.jellyfinUserId,
          serverName: session.serverName,
          connected: true,
        });
        await onRefreshJellyfinConfig();
      }
      setPassword('');
      setJfStatus(`Connected to ${session.serverName} (${formatCompactNumber(items.length)} items synced).`);
    } catch (err) {
      setJfError(err instanceof Error ? err.message : 'Failed to connect to Jellyfin server.');
    } finally {
      setJfBusy(false);
    }
  };

  const handleSyncJellyfin = async () => {
    if (!jellyfinSession) return;
    setJfBusy(true);
    setJfError(null);
    try {
      const items = await fetchJellyfinLibraryItems(jellyfinSession);
      onSetJellyfinSession(jellyfinSession, items);
      setJfStatus(`Synced ${formatCompactNumber(items.length)} items from ${jellyfinSession.serverName}.`);
    } catch (err) {
      setJfError(err instanceof Error ? err.message : 'Failed to sync Jellyfin library.');
    } finally {
      setJfBusy(false);
    }
  };

  return (
    <div className="space-y-6 min-w-0 w-full">
      <h1 className="text-2xl font-semibold tracking-tight text-white">Library</h1>

      <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
        <button
          type="button"
          onClick={() => setSubTab('continue')}
          className={`px-4 py-2 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
            subTab === 'continue'
              ? 'bg-white text-black'
              : 'bg-black text-neutral-400 border border-neutral-800 hover:text-white'
          }`}
        >
          Continue Watching
        </button>
        <button
          type="button"
          onClick={() => setSubTab('history')}
          className={`px-4 py-2 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
            subTab === 'history'
              ? 'bg-white text-black'
              : 'bg-black text-neutral-400 border border-neutral-800 hover:text-white'
          }`}
        >
          Watch History
        </button>
        <button
          type="button"
          onClick={() => setSubTab('jellyfin')}
          className={`px-4 py-2 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
            subTab === 'jellyfin'
              ? 'bg-white text-black'
              : 'bg-black text-neutral-400 border border-neutral-800 hover:text-white'
          }`}
        >
          Jellyfin Server
        </button>
      </div>

      {subTab === 'continue' && (
        <>
          {!user ? (
            <div className="border border-neutral-800 rounded-2xl p-8 text-center space-y-4">
              <p className="text-sm text-neutral-400">
                Sign in to sync your playback progress across devices.
              </p>
              <button
                type="button"
                disabled={authLoading}
                onClick={onSignIn}
                className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50"
              >
                {authLoading ? 'Signing in...' : 'Sign in with Google'}
              </button>
            </div>
          ) : continueWatching.length === 0 ? (
            <div className="border border-neutral-800 rounded-2xl p-8 text-center">
              <p className="text-sm text-neutral-400">No items currently in progress.</p>
            </div>
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
              {continueWatching.map(({ item, entry }) => {
                const lock = getMediaLock?.(item);
                return (
                  <MediaCard
                    key={item.id}
                    item={item}
                    libraryEntry={entry}
                    onSelect={onSelectMedia}
                    onToggleBookmark={onToggleBookmark}
                    isLocked={lock?.locked}
                    requiredTierBadge={lock?.badge}
                  />
                );
              })}
            </div>
          )}
        </>
      )}

      {subTab === 'history' && (
        <>
          {!user ? (
            <div className="border border-neutral-800 rounded-2xl p-8 text-center space-y-4">
              <p className="text-sm text-neutral-400">Sign in to view your watch history.</p>
              <button
                type="button"
                disabled={authLoading}
                onClick={onSignIn}
                className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50"
              >
                {authLoading ? 'Signing in...' : 'Sign in with Google'}
              </button>
            </div>
          ) : watchHistory.length === 0 ? (
            <div className="border border-neutral-800 rounded-2xl p-8 text-center">
              <p className="text-sm text-neutral-400">Your watch history is empty.</p>
            </div>
          ) : (
            <div className="border border-neutral-800 rounded-2xl divide-y divide-neutral-900">
              {watchHistory.map(({ item, entry }) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectMedia(item.id)}
                  className="w-full px-4 py-3.5 text-left flex items-center justify-between gap-3 hover:bg-neutral-950 transition-colors"
                >
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-white truncate">{item.title}</div>
                    <div className="text-xs text-neutral-500">
                      {categoryLabel(item.category)}
                      {entry.lastPage ? ` · Page ${entry.lastPage}` : ''}
                    </div>
                  </div>
                  <span className="text-xs font-mono-tabular text-neutral-400 shrink-0">
                    {Math.round(entry.progressPercent)}%
                  </span>
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {subTab === 'jellyfin' && (
        <div className="space-y-6">
          <form
            onSubmit={handleConnectJellyfin}
            className="border border-neutral-800 rounded-2xl p-5 space-y-4"
          >
            <div className="flex items-center gap-2.5">
              <Server className="w-4 h-4 text-neutral-400" strokeWidth={1.75} />
              <h2 className="text-base font-semibold text-white">Connect External Jellyfin Server</h2>
            </div>

            {jfStatus && (
              <div className="border border-neutral-700 rounded-xl px-3.5 py-2.5 text-xs text-white bg-neutral-950">
                {jfStatus}
              </div>
            )}
            {jfError && (
              <div className="border border-neutral-700 rounded-xl px-3.5 py-2.5 text-xs text-neutral-200 bg-neutral-950">
                {jfError}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <input
                type="text"
                inputMode="url"
                required
                placeholder="https://jellyfin.yourdomain.com"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
              />
              <input
                type="text"
                required
                placeholder="Username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
              />
              <input
                type="password"
                placeholder="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={jfBusy}
                className="h-11 px-5 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50"
              >
                {jfBusy ? 'Connecting...' : jellyfinSession ? 'Reconnect' : 'Connect & Sync'}
              </button>

              {jellyfinSession && (
                <>
                  <button
                    type="button"
                    disabled={jfBusy}
                    onClick={handleSyncJellyfin}
                    className="h-11 px-5 rounded-full border border-neutral-800 text-sm text-white hover:bg-neutral-900"
                  >
                    Sync Library
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      onSetJellyfinSession(null, []);
                      if (user) {
                        await clearJellyfinConfig(user.uid);
                        await onRefreshJellyfinConfig();
                      }
                      setJfStatus('Disconnected from Jellyfin.');
                    }}
                    className="h-11 px-4 rounded-full border border-neutral-800 text-sm text-neutral-400 hover:text-white flex items-center gap-1.5"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Disconnect</span>
                  </button>
                </>
              )}
            </div>
          </form>

          {jellyfinItems.length > 0 && (
            <div className="space-y-3">
              <h3 className="text-sm font-medium text-neutral-300">
                Synced Jellyfin Media ({formatCompactNumber(jellyfinItems.length)})
              </h3>
              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                {jellyfinItems.map((item) => (
                  <MediaCard key={item.id} item={item} onSelect={onSelectMedia} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

// --- Profile View ---

interface ProfileViewProps {
  user: User | null;
  profile: UserProfile | null;
  onSignIn: () => void;
  onSignOut: () => void;
  onOpenAdmin: () => void;
  onProfileUpdated: () => Promise<void>;
  authLoading?: boolean;
  onOpenPrivacy?: () => void;
  onOpenTerms?: () => void;
  onOpenPremium?: () => void;
  onOpenCredits?: () => void;
  onAdminSignIn?: (email: string, pass: string) => Promise<void>;
}

export const ProfileView: React.FC<ProfileViewProps> = ({
  user,
  profile,
  onSignIn,
  onSignOut,
  onOpenAdmin,
  onProfileUpdated,
  authLoading = false,
  onOpenPrivacy,
  onOpenTerms,
  onOpenPremium,
  onOpenCredits,
  onAdminSignIn,
}) => {
  const [displayName, setDisplayName] = useState(profile?.displayName || user?.displayName || '');
  const [adminEmailInput, setAdminEmailInput] = useState('');
  const [adminPassInput, setAdminPassInput] = useState('');
  const [adminAuthErr, setAdminAuthErr] = useState<string | null>(null);
  const [adminAuthBusy, setAdminAuthBusy] = useState(false);
  const [prefs, setPrefs] = useState<UserPreferences>(
    profile?.preferences || {
      defaultPlaybackSpeed: 1,
      autoplayNext: true,
      preferredQuality: 'auto',
    }
  );
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [prefError, setPrefError] = useState<string | null>(null);

  useEffect(() => {
    setDisplayName(profile?.displayName || user?.displayName || '');
    if (profile?.preferences) {
      setPrefs(profile.preferences);
    }
  }, [profile, user]);


  // Multi-Profile State bounded by tier limit
  const [subProfiles, setSubProfiles] = useState<SubProfile[]>([]);
  const [maxProfiles, setMaxProfiles] = useState<number>(1);
  const [activeProfileId, setActiveProfileId] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return window.localStorage.getItem('ait_active_profile') || 'primary';
    }
    return 'primary';
  });
  const [newProfileName, setNewProfileName] = useState('');
  const [newProfileKids, setNewProfileKids] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  const loadSubProfiles = useCallback(async () => {
    if (!user) return;
    const res = await fetchUserProfiles();
    setSubProfiles(res.profiles);
    setMaxProfiles(res.maxProfiles);
    if (res.profiles.length > 0 && !res.profiles.some((p) => p.id === activeProfileId)) {
      setActiveProfileId(res.profiles[0].id);
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('ait_active_profile', res.profiles[0].id);
      }
    }
  }, [user, activeProfileId]);

  useEffect(() => {
    void loadSubProfiles();
  }, [loadSubProfiles]);

  const handleSelectSubProfile = (profileId: string) => {
    setActiveProfileId(profileId);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('ait_active_profile', profileId);
    }
  };

  const handleCreateSubProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProfileName.trim() || profileBusy) return;
    setProfileBusy(true);
    setProfileError(null);
    try {
      const created = await addUserProfile(newProfileName.trim(), undefined, newProfileKids);
      setNewProfileName('');
      setNewProfileKids(false);
      await loadSubProfiles();
      handleSelectSubProfile(created.id);
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : 'Unable to add profile.');
    } finally {
      setProfileBusy(false);
    }
  };

  const handleDeleteSubProfile = async (profileId: string) => {
    setProfileBusy(true);
    setProfileError(null);
    try {
      await deleteUserProfile(profileId);
      await loadSubProfiles();
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : 'Unable to delete profile.');
    } finally {
      setProfileBusy(false);
    }
  };

  const isAdmin = isVerifiedAdminEmail(user);

  if (!user) {
    return (
      <div className="space-y-6 max-w-md mx-auto">
        <h1 className="text-2xl font-semibold tracking-tight text-white text-center">Profile</h1>
        <div className="border border-neutral-800 rounded-2xl p-6 sm:p-8 space-y-5 bg-black">
          <h2 className="text-base font-medium text-white text-center">Sign in to Luffi</h2>
          <p className="text-xs text-neutral-400 text-center">
            Google sign-in or authorized admin email/password access. Other accounts are disabled by admin.
          </p>

          <button
            type="button"
            disabled={authLoading}
            onClick={onSignIn}
            className="w-full h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50 transition-colors"
          >
            {authLoading ? 'Signing in...' : 'Continue with Google'}
          </button>

          <div className="relative flex py-2 items-center">
            <div className="flex-grow border-t border-neutral-800" />
            <span className="flex-shrink mx-4 text-[11px] text-neutral-500 uppercase">or admin sign-in</span>
            <div className="flex-grow border-t border-neutral-800" />
          </div>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!onAdminSignIn) return;
              if (!isAdminEmail(adminEmailInput)) {
                setAdminAuthErr(
                  'Email sign-in is disabled for non-admin accounts. Please use Continue with Google.'
                );
                return;
              }
              setAdminAuthBusy(true);
              setAdminAuthErr(null);
              try {
                await onAdminSignIn(adminEmailInput, adminPassInput);
              } catch (err) {
                setAdminAuthErr(err instanceof Error ? err.message : 'Sign-in disabled or incorrect credentials.');
              } finally {
                setAdminAuthBusy(false);
              }
            }}
            className="space-y-3"
          >
            {adminAuthErr && (
              <div className="border border-white/50 rounded-xl px-3.5 py-2.5 text-xs text-white bg-neutral-950">
                {adminAuthErr}
              </div>
            )}
            <input
              type="email"
              required
              placeholder="Admin Email"
              value={adminEmailInput}
              onChange={(e) => setAdminEmailInput(e.target.value)}
              className="w-full h-11 px-3.5 rounded-xl bg-neutral-900 border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
            />
            <input
              type="password"
              required
              placeholder="Password"
              value={adminPassInput}
              onChange={(e) => setAdminPassInput(e.target.value)}
              className="w-full h-11 px-3.5 rounded-xl bg-neutral-900 border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
            />
            <button
              type="submit"
              disabled={adminAuthBusy}
              className="w-full h-11 px-6 rounded-full border border-neutral-700 text-white text-sm font-medium hover:bg-neutral-900 disabled:opacity-50 transition-colors"
            >
              {adminAuthBusy ? 'Signing in...' : 'Sign In with Email & Password'}
            </button>
          </form>
        </div>

        {/* Legal card for unauthenticated users as well */}
        <div className="border border-neutral-800 rounded-2xl p-5 space-y-2 text-xs text-neutral-400">
          <div className="font-medium text-white text-sm">Stream Aggregator Notice</div>
          <p className="leading-relaxed">
            Luffi indexes and aggregates media from authorized third-party providers and personal servers. Luffi does not host media files on its servers.
          </p>
          <div className="flex items-center gap-3 pt-1 text-neutral-300">
            {onOpenTerms && (
              <button
                type="button"
                onClick={onOpenTerms}
                className="hover:text-white underline underline-offset-4"
              >
                Terms of Service
              </button>
            )}
            {onOpenPrivacy && (
              <button
                type="button"
                onClick={onOpenPrivacy}
                className="hover:text-white underline underline-offset-4"
              >
                Privacy Policy
              </button>
            )}
          </div>
        </div>

        {onOpenCredits && (
          <button
            type="button"
            onClick={onOpenCredits}
            className="w-full border border-neutral-800 rounded-2xl p-4 sm:p-5 flex items-center justify-between gap-3 text-left hover:border-neutral-700 hover:bg-neutral-950/60 transition-colors"
          >
            <div className="flex items-center gap-3 min-w-0">
              <Award className="w-4 h-4 text-neutral-300 shrink-0" strokeWidth={1.75} />
              <div className="min-w-0">
                <div className="text-sm font-medium text-white">Credits</div>
                <div className="text-xs text-neutral-400 truncate">
                  Aggregator notice, ownership &amp; special thanks
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-neutral-500 shrink-0" />
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6 min-w-0 w-full">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight text-white">Profile</h1>
        <button
          type="button"
          onClick={onSignOut}
          className="h-10 px-4 rounded-full border border-neutral-800 text-xs text-neutral-300 hover:text-white hover:bg-neutral-900 flex items-center gap-2 shrink-0"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Sign out</span>
        </button>
      </div>

      {/* User Card */}
      <div className="border border-neutral-800 rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5 min-w-0 flex-1">
          {user.photoURL ? (
            <img
              src={user.photoURL}
              alt={user.displayName || 'Profile'}
              referrerPolicy="no-referrer"
              className="w-12 h-12 rounded-full border border-neutral-800 object-cover shrink-0"
            />
          ) : (
            <div className="w-12 h-12 rounded-full border border-neutral-800 flex items-center justify-center text-sm font-medium text-white shrink-0">
              {(user.displayName || user.email || 'U').charAt(0).toUpperCase()}
            </div>
          )}
          <div className="min-w-0">
            <div className="text-base font-medium text-white truncate">
              {profile?.displayName || user.displayName || 'Member'}
            </div>
            <div className="text-xs text-neutral-500 truncate">{user.email}</div>
          </div>
        </div>

        {isAdmin && (
          <button
            type="button"
            onClick={onOpenAdmin}
            className="h-10 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 flex items-center gap-1.5 shrink-0"
          >
            <Shield className="w-3.5 h-3.5" />
            <span>Admin Panel</span>
          </button>
        )}
      </div>

      {/* Multi-Profiles Manager (Tier-Enforced) */}
      <div className="border border-neutral-800 rounded-2xl p-5 space-y-4 bg-black">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Users className="w-4 h-4 text-neutral-400" strokeWidth={1.75} />
            <h2 className="text-base font-semibold text-white">Profiles</h2>
          </div>
          <span className="text-xs font-mono-tabular text-neutral-400">
            {subProfiles.length} / {maxProfiles} used
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {subProfiles.map((sp) => {
            const isSelected = sp.id === activeProfileId;
            return (
              <div
                key={sp.id}
                className={`p-3 rounded-xl border flex items-center justify-between gap-3 transition-colors ${
                  isSelected
                    ? 'border-white bg-neutral-950'
                    : 'border-neutral-800 bg-black hover:border-neutral-700'
                }`}
              >
                <button
                  type="button"
                  onClick={() => handleSelectSubProfile(sp.id)}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left"
                >
                  <div className="w-8 h-8 rounded-full border border-neutral-800 bg-neutral-950 flex items-center justify-center text-xs font-medium text-white shrink-0">
                    {sp.name.charAt(0).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-sm font-medium text-white truncate">{sp.name}</span>
                      {sp.isKids && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full border border-neutral-700 text-neutral-300">
                          Kids
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] text-neutral-500">
                      {sp.isPrimary ? 'Primary' : 'Member'}
                    </span>
                  </div>
                </button>

                <div className="flex items-center gap-1.5 shrink-0">
                  {isSelected && <Check className="w-4 h-4 text-white" />}
                  {!sp.isPrimary && (
                    <button
                      type="button"
                      disabled={profileBusy}
                      onClick={() => void handleDeleteSubProfile(sp.id)}
                      aria-label={`Delete profile ${sp.name}`}
                      className="p-1.5 text-neutral-500 hover:text-white rounded-lg transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {profileError && (
          <div className="border border-neutral-800 rounded-xl px-3.5 py-2.5 text-xs text-neutral-200 bg-neutral-950 flex flex-wrap items-center justify-between gap-2">
            <span>{profileError}</span>
            {onOpenPremium && (
              <button
                type="button"
                onClick={onOpenPremium}
                className="underline underline-offset-4 text-white"
              >
                Upgrade Tier
              </button>
            )}
          </div>
        )}

        {subProfiles.length < maxProfiles ? (
          <form onSubmit={handleCreateSubProfile} className="flex flex-wrap items-center gap-2 pt-1">
            <input
              type="text"
              value={newProfileName}
              onChange={(e) => setNewProfileName(e.target.value)}
              placeholder="New profile name"
              maxLength={32}
              className="flex-1 min-w-[160px] h-10 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white placeholder:text-neutral-600 focus:outline-none focus:border-neutral-500"
            />
            <label className="flex items-center gap-1.5 text-xs text-neutral-400 px-2 cursor-pointer">
              <input
                type="checkbox"
                checked={newProfileKids}
                onChange={(e) => setNewProfileKids(e.target.checked)}
                className="accent-white w-3.5 h-3.5"
              />
              <span>Kids</span>
            </label>
            <button
              type="submit"
              disabled={profileBusy || !newProfileName.trim()}
              className="h-10 px-4 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 disabled:opacity-40 inline-flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Profile</span>
            </button>
          </form>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs text-neutral-500">
            <span>Profile limit reached for your current pass.</span>
            {onOpenPremium && (
              <button
                type="button"
                onClick={onOpenPremium}
                className="h-9 px-4 rounded-full border border-neutral-800 text-white hover:bg-neutral-900 transition-colors"
              >
                Unlock More Profiles
              </button>
            )}
          </div>
        )}
      </div>

      {/* Preferences Form */}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setSaving(true);
          setSavedMsg(null);
          setPrefError(null);
          try {
            await updateUserProfileSelf(user.uid, {
              displayName,
              preferences: prefs,
            });
            await onProfileUpdated();
            setSavedMsg('Preferences saved.');
          } catch (err) {
            setPrefError(extractReadableError(err, 'Failed to save preferences.'));
          } finally {
            setSaving(false);
          }
        }}
        className="border border-neutral-800 rounded-2xl p-5 space-y-4"
      >
        <h2 className="text-base font-semibold text-white">Account & Playback Preferences</h2>

        {savedMsg && (
          <div className="border border-neutral-700 rounded-xl px-3.5 py-2.5 text-xs text-neutral-200 bg-neutral-950">
            {savedMsg}
          </div>
        )}
        {prefError && (
          <div className="border border-white/50 rounded-xl px-3.5 py-2.5 text-xs text-white bg-neutral-950">
            {prefError}
          </div>
        )}

        <div>
          <label className="block text-xs text-neutral-400 mb-1.5">Display Name</label>
          <input
            type="text"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white focus:outline-none focus:border-neutral-500"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs text-neutral-400 mb-1.5">
              Default Playback Speed
            </label>
            <CustomSelect
              value={String(prefs.defaultPlaybackSpeed)}
              options={[
                { value: '0.75', label: '0.75x' },
                { value: '1', label: '1x' },
                { value: '1.25', label: '1.25x' },
                { value: '1.5', label: '1.5x' },
                { value: '2', label: '2x' },
              ]}
              onChange={(val) =>
                setPrefs((p) => ({ ...p, defaultPlaybackSpeed: Number(val) }))
              }
              ariaLabel="Default Playback Speed"
            />
          </div>

          <div>
            <label className="block text-xs text-neutral-400 mb-1.5">Preferred Quality</label>
            <CustomSelect
              value={prefs.preferredQuality}
              options={[
                { value: 'auto', label: 'Auto' },
                { value: '1080p', label: '1080p' },
                { value: '720p', label: '720p' },
              ]}
              onChange={(val) => setPrefs((p) => ({ ...p, preferredQuality: val }))}
              ariaLabel="Preferred Quality"
            />
          </div>
        </div>

        <label className="flex items-center gap-2.5 text-sm text-neutral-300 cursor-pointer">
          <input
            type="checkbox"
            checked={prefs.autoplayNext}
            onChange={(e) => setPrefs((p) => ({ ...p, autoplayNext: e.target.checked }))}
            className="accent-white w-4 h-4"
          />
          <span>Autoplay next episode</span>
        </label>

        <button
          type="submit"
          disabled={saving}
          className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50"
        >
          {saving ? 'Saving...' : 'Save Preferences'}
        </button>
      </form>

      {/* Legal & Platform Info Card */}
      <div className="border border-neutral-800 rounded-2xl p-5 space-y-3">
        <h2 className="text-base font-semibold text-white">Platform & Stream Aggregation</h2>
        <p className="text-xs text-neutral-400 leading-relaxed">
          Luffi operates as a search index and stream aggregator. Luffi does not host, store, or broadcast media files on platform servers. Content is streamed directly from authorized external endpoints or your personal media server.
        </p>
        <div className="flex flex-wrap items-center gap-3 pt-1">
          {onOpenTerms && (
            <button
              type="button"
              onClick={onOpenTerms}
              className="h-9 px-4 rounded-full border border-neutral-800 text-xs text-neutral-300 hover:text-white hover:bg-neutral-900 transition-colors"
            >
              Terms of Service
            </button>
          )}
          {onOpenPrivacy && (
            <button
              type="button"
              onClick={onOpenPrivacy}
              className="h-9 px-4 rounded-full border border-neutral-800 text-xs text-neutral-300 hover:text-white hover:bg-neutral-900 transition-colors"
            >
              Privacy Policy
            </button>
          )}
        </div>
      </div>

      {/* Credits Section */}
      {onOpenCredits && (
        <button
          type="button"
          onClick={onOpenCredits}
          className="w-full border border-neutral-800 rounded-2xl p-5 flex items-center justify-between gap-3 text-left hover:border-neutral-700 hover:bg-neutral-950/60 transition-colors"
        >
          <div className="flex items-center gap-3 min-w-0">
            <Award className="w-4 h-4 text-neutral-300 shrink-0" strokeWidth={1.75} />
            <div className="min-w-0">
              <div className="text-base font-semibold text-white">Credits</div>
              <div className="text-xs text-neutral-400 truncate">
                Aggregator notice, ownership &amp; special thanks
              </div>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-neutral-500 shrink-0" />
        </button>
      )}
    </div>
  );
};

