import React, { useMemo, useState } from 'react';
import { LogOut, Server, Shield, Trash2 } from 'lucide-react';
import type { User } from 'firebase/auth';
import { authenticateJellyfin, fetchJellyfinLibraryItems } from '../services/jellyfinService';
import {
  clearJellyfinConfig,
  isVerifiedAdminEmail,
  saveJellyfinConfig,
  updateUserProfileSelf,
} from '../services/firestoreService';
import { categoryLabel } from '../lib/validators';
import type {
  JellyfinConfig,
  JellyfinSession,
  MediaCategory,
  MediaItem,
  UserLibraryEntry,
  UserPreferences,
  UserProfile,
} from '../types';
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
    mediaUrl: '',
    embedUrl: '',
    subtitleUrl: '',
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
}

export const BookmarksView: React.FC<BookmarksViewProps> = ({
  user,
  catalog,
  libraryEntries,
  onSelectMedia,
  onToggleBookmark,
  onSignIn,
  authLoading = false,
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
    <div className="space-y-6">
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
          {items.map(({ item, entry }) => (
            <MediaCard
              key={item.id}
              item={item}
              libraryEntry={entry}
              onSelect={onSelectMedia}
              onToggleBookmark={onToggleBookmark}
            />
          ))}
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
      setJfStatus(`Connected to ${session.serverName} (${items.length} items synced).`);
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
      setJfStatus(`Synced ${items.length} items from ${jellyfinSession.serverName}.`);
    } catch (err) {
      setJfError(err instanceof Error ? err.message : 'Failed to sync Jellyfin library.');
    } finally {
      setJfBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight text-white">Library</h1>

      <div className="flex items-center gap-2 overflow-x-auto pb-1">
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
              {continueWatching.map(({ item, entry }) => (
                <MediaCard
                  key={item.id}
                  item={item}
                  libraryEntry={entry}
                  onSelect={onSelectMedia}
                  onToggleBookmark={onToggleBookmark}
                />
              ))}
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
                type="url"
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
                Synced Jellyfin Media ({jellyfinItems.length})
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
}

export const ProfileView: React.FC<ProfileViewProps> = ({
  user,
  profile,
  onSignIn,
  onSignOut,
  onOpenAdmin,
  onProfileUpdated,
  authLoading = false,
}) => {
  const [displayName, setDisplayName] = useState(profile?.displayName || user?.displayName || '');
  const [prefs, setPrefs] = useState<UserPreferences>(
    profile?.preferences || {
      defaultPlaybackSpeed: 1,
      autoplayNext: true,
      preferredQuality: 'auto',
    }
  );
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const isAdmin = isVerifiedAdminEmail(user);

  if (!user) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight text-white">Profile</h1>
        <div className="border border-neutral-800 rounded-2xl p-8 text-center space-y-4">
          <h2 className="text-base font-medium text-white">Sign in to AIT</h2>
          <p className="text-sm text-neutral-400 max-w-md mx-auto">
            Create an account or sign in with Google to save bookmarks, favorites, watch history, playback preferences, and Jellyfin connections.
          </p>
          <button
            type="button"
            disabled={authLoading}
            onClick={onSignIn}
            className="h-11 px-6 rounded-full bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50 transition-colors"
          >
            {authLoading ? 'Signing in...' : 'Continue with Google'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight text-white">Profile</h1>
        <button
          type="button"
          onClick={onSignOut}
          className="h-10 px-4 rounded-full border border-neutral-800 text-xs text-neutral-300 hover:text-white hover:bg-neutral-900 flex items-center gap-2"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Sign out</span>
        </button>
      </div>

      {/* User Card */}
      <div className="border border-neutral-800 rounded-2xl p-5 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3.5 min-w-0">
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

      {/* Preferences Form */}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setSaving(true);
          setSavedMsg(null);
          try {
            await updateUserProfileSelf(user.uid, {
              displayName,
              preferences: prefs,
            });
            await onProfileUpdated();
            setSavedMsg('Preferences saved.');
          } finally {
            setSaving(false);
          }
        }}
        className="border border-neutral-800 rounded-2xl p-5 space-y-4"
      >
        <h2 className="text-base font-semibold text-white">Account & Playback Preferences</h2>

        {savedMsg && (
          <div className="border border-neutral-700 rounded-xl px-3.5 py-2.5 text-xs text-white bg-neutral-950">
            {savedMsg}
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
            <select
              value={prefs.defaultPlaybackSpeed}
              onChange={(e) =>
                setPrefs((p) => ({ ...p, defaultPlaybackSpeed: Number(e.target.value) }))
              }
              className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
            >
              {[0.75, 1, 1.25, 1.5, 2].map((s) => (
                <option key={s} value={s}>
                  {s}x
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs text-neutral-400 mb-1.5">Preferred Quality</label>
            <select
              value={prefs.preferredQuality}
              onChange={(e) => setPrefs((p) => ({ ...p, preferredQuality: e.target.value }))}
              className="w-full h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white"
            >
              <option value="auto">Auto</option>
              <option value="1080p">1080p</option>
              <option value="720p">720p</option>
            </select>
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
    </div>
  );
};
