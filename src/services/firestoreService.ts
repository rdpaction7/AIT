import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import type { User } from 'firebase/auth';
import {
  ADMIN_EMAILS,
  db,
  handleFirestoreError,
  OperationType,
  storage,
} from '../lib/firebase';
import { clampString, generateSafeId, sanitizeUrlOrEmpty, slugify } from '../lib/validators';
import type {
  CategoryItem,
  EpisodeItem,
  ExternalSource,
  HomepageConfig,
  JellyfinConfig,
  MediaItem,
  SearchHistoryEntry,
  UserLibraryEntry,
  UserPreferences,
  UserProfile,
} from '../types';

export const DEFAULT_HOMEPAGE_SECTIONS = [
  'featured',
  'continue_watching',
  'recently_added',
  'trending',
  'recommended',
  'movie',
  'tv_show',
  'anime',
  'music',
  'course',
  'pdf',
];

export const DEFAULT_PREFERENCES: UserPreferences = {
  defaultPlaybackSpeed: 1,
  autoplayNext: true,
  preferredQuality: 'auto',
};

export function isVerifiedAdminEmail(user: User | null): boolean {
  return Boolean(user && user.emailVerified && user.email && ADMIN_EMAILS.includes(user.email));
}

// --- Media Catalog ---

export async function fetchAllMedia(maxItems = 200): Promise<MediaItem[]> {
  const path = 'media';
  try {
    const q = query(collection(db, path), orderBy('createdAt', 'desc'), limit(maxItems));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MediaItem, 'id'>) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function fetchMediaById(mediaId: string): Promise<MediaItem | null> {
  const path = `media/${mediaId}`;
  try {
    const snap = await getDoc(doc(db, 'media', mediaId));
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<MediaItem, 'id'>) };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export interface MediaDraftInput {
  id?: string;
  title: string;
  description: string;
  category: MediaItem['category'];
  genres: string[];
  releaseYear: number | null;
  thumbnailUrl: string;
  sourceType: MediaItem['sourceType'];
  mediaUrl: string;
  embedUrl: string;
  subtitleUrl: string;
  durationSeconds: number | null;
  authorOrCreator: string;
  featured: boolean;
  externalSourceId?: string;
}

export async function saveMediaItem(
  input: MediaDraftInput,
  adminUid: string
): Promise<string> {
  const isNew = !input.id;
  const mediaId = input.id || generateSafeId('media');
  const path = `media/${mediaId}`;

  const cleanGenres = input.genres
    .map((g) => clampString(g, 50))
    .filter(Boolean)
    .slice(0, 10);

  const cleanYear =
    input.releaseYear && input.releaseYear >= 1888 && input.releaseYear <= 2100
      ? Math.round(input.releaseYear)
      : null;

  const cleanDuration =
    input.durationSeconds && input.durationSeconds >= 0 && input.durationSeconds <= 864000
      ? Math.round(input.durationSeconds)
      : null;

  try {
    if (isNew) {
      await setDoc(doc(db, 'media', mediaId), {
        title: clampString(input.title, 200),
        description: clampString(input.description, 3000),
        category: input.category,
        genres: cleanGenres,
        releaseYear: cleanYear,
        thumbnailUrl: sanitizeUrlOrEmpty(input.thumbnailUrl, 2048),
        sourceType: input.sourceType,
        mediaUrl: sanitizeUrlOrEmpty(input.mediaUrl, 2048),
        embedUrl: sanitizeUrlOrEmpty(input.embedUrl, 2048),
        subtitleUrl: sanitizeUrlOrEmpty(input.subtitleUrl, 2048),
        durationSeconds: cleanDuration,
        authorOrCreator: clampString(input.authorOrCreator, 200),
        featured: Boolean(input.featured),
        viewCount: 0,
        externalSourceId: clampString(input.externalSourceId || '', 128),
        createdBy: adminUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'media', mediaId), {
        title: clampString(input.title, 200),
        description: clampString(input.description, 3000),
        category: input.category,
        genres: cleanGenres,
        releaseYear: cleanYear,
        thumbnailUrl: sanitizeUrlOrEmpty(input.thumbnailUrl, 2048),
        sourceType: input.sourceType,
        mediaUrl: sanitizeUrlOrEmpty(input.mediaUrl, 2048),
        embedUrl: sanitizeUrlOrEmpty(input.embedUrl, 2048),
        subtitleUrl: sanitizeUrlOrEmpty(input.subtitleUrl, 2048),
        durationSeconds: cleanDuration,
        authorOrCreator: clampString(input.authorOrCreator, 200),
        featured: Boolean(input.featured),
        externalSourceId: clampString(input.externalSourceId || '', 128),
        updatedAt: serverTimestamp(),
      });
    }
    return mediaId;
  } catch (error) {
    handleFirestoreError(error, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function deleteMediaItem(mediaId: string): Promise<void> {
  const path = `media/${mediaId}`;
  try {
    const epsSnap = await getDocs(query(collection(db, 'media', mediaId, 'episodes'), limit(100)));
    for (const epDoc of epsSnap.docs) {
      await deleteDoc(epDoc.ref);
    }
    await deleteDoc(doc(db, 'media', mediaId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function incrementMediaViewCount(mediaId: string): Promise<void> {
  if (mediaId.startsWith('jf_')) return;
  const path = `media/${mediaId}`;
  try {
    await updateDoc(doc(db, 'media', mediaId), {
      viewCount: increment(1),
      updatedAt: serverTimestamp(),
    });
  } catch {
    // Non-fatal if unauthenticated or offline; do not interrupt playback
  }
}

// --- Episodes / Tracks / Modules ---

export async function fetchEpisodes(mediaId: string): Promise<EpisodeItem[]> {
  if (mediaId.startsWith('jf_')) return [];
  const path = `media/${mediaId}/episodes`;
  try {
    const q = query(collection(db, 'media', mediaId, 'episodes'), limit(150));
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<EpisodeItem, 'id'>) }))
      .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export interface EpisodeDraftInput {
  id?: string;
  title: string;
  episodeNumber: number;
  seasonNumber: number;
  description: string;
  sourceType: EpisodeItem['sourceType'];
  mediaUrl: string;
  embedUrl: string;
  subtitleUrl: string;
  durationSeconds: number | null;
}

export async function saveEpisodeItem(
  mediaId: string,
  input: EpisodeDraftInput
): Promise<string> {
  const isNew = !input.id;
  const episodeId = input.id || generateSafeId('ep');
  const path = `media/${mediaId}/episodes/${episodeId}`;
  const cleanDuration =
    input.durationSeconds && input.durationSeconds >= 0 && input.durationSeconds <= 864000
      ? Math.round(input.durationSeconds)
      : null;

  try {
    if (isNew) {
      await setDoc(doc(db, 'media', mediaId, 'episodes', episodeId), {
        title: clampString(input.title, 200),
        episodeNumber: Math.max(1, Math.round(input.episodeNumber)),
        seasonNumber: Math.max(1, Math.round(input.seasonNumber)),
        description: clampString(input.description, 1500),
        sourceType: input.sourceType,
        mediaUrl: sanitizeUrlOrEmpty(input.mediaUrl, 2048),
        embedUrl: sanitizeUrlOrEmpty(input.embedUrl, 2048),
        subtitleUrl: sanitizeUrlOrEmpty(input.subtitleUrl, 2048),
        durationSeconds: cleanDuration,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'media', mediaId, 'episodes', episodeId), {
        title: clampString(input.title, 200),
        episodeNumber: Math.max(1, Math.round(input.episodeNumber)),
        seasonNumber: Math.max(1, Math.round(input.seasonNumber)),
        description: clampString(input.description, 1500),
        sourceType: input.sourceType,
        mediaUrl: sanitizeUrlOrEmpty(input.mediaUrl, 2048),
        embedUrl: sanitizeUrlOrEmpty(input.embedUrl, 2048),
        subtitleUrl: sanitizeUrlOrEmpty(input.subtitleUrl, 2048),
        durationSeconds: cleanDuration,
        updatedAt: serverTimestamp(),
      });
    }
    return episodeId;
  } catch (error) {
    handleFirestoreError(error, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function deleteEpisodeItem(mediaId: string, episodeId: string): Promise<void> {
  const path = `media/${mediaId}/episodes/${episodeId}`;
  try {
    await deleteDoc(doc(db, 'media', mediaId, 'episodes', episodeId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// --- Categories & Genres ---

export async function fetchCategories(): Promise<CategoryItem[]> {
  const path = 'categories';
  try {
    const q = query(collection(db, path), limit(100));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<CategoryItem, 'id'>) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCategory(
  name: string,
  mediaType: CategoryItem['mediaType'],
  id?: string
): Promise<string> {
  const isNew = !id;
  const catId = id || generateSafeId('cat');
  const path = `categories/${catId}`;
  const cleanName = clampString(name, 80);
  const cleanSlug = slugify(cleanName) || catId.toLowerCase();

  try {
    if (isNew) {
      await setDoc(doc(db, 'categories', catId), {
        name: cleanName,
        slug: cleanSlug,
        mediaType,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'categories', catId), {
        name: cleanName,
        slug: cleanSlug,
        mediaType,
        updatedAt: serverTimestamp(),
      });
    }
    return catId;
  } catch (error) {
    handleFirestoreError(error, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function deleteCategory(categoryId: string): Promise<void> {
  const path = `categories/${categoryId}`;
  try {
    await deleteDoc(doc(db, 'categories', categoryId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// --- External Authorized Content Sources ---

export async function fetchExternalSources(): Promise<ExternalSource[]> {
  const path = 'external_sources';
  try {
    const snap = await getDocs(query(collection(db, path), limit(100)));
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ExternalSource, 'id'>) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveExternalSource(
  input: Omit<ExternalSource, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<string> {
  const isNew = !input.id;
  const sourceId = input.id || generateSafeId('src');
  const path = `external_sources/${sourceId}`;
  try {
    if (isNew) {
      await setDoc(doc(db, 'external_sources', sourceId), {
        name: clampString(input.name, 120),
        baseUrl: sanitizeUrlOrEmpty(input.baseUrl, 500) || clampString(input.baseUrl, 500),
        sourceKind: input.sourceKind,
        enabled: Boolean(input.enabled),
        notes: clampString(input.notes, 500),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'external_sources', sourceId), {
        name: clampString(input.name, 120),
        baseUrl: sanitizeUrlOrEmpty(input.baseUrl, 500) || clampString(input.baseUrl, 500),
        sourceKind: input.sourceKind,
        enabled: Boolean(input.enabled),
        notes: clampString(input.notes, 500),
        updatedAt: serverTimestamp(),
      });
    }
    return sourceId;
  } catch (error) {
    handleFirestoreError(error, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function deleteExternalSource(sourceId: string): Promise<void> {
  const path = `external_sources/${sourceId}`;
  try {
    await deleteDoc(doc(db, 'external_sources', sourceId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// --- Homepage Config ---

export async function fetchHomepageConfig(): Promise<HomepageConfig> {
  const path = 'homepage_config/main';
  try {
    const snap = await getDoc(doc(db, 'homepage_config', 'main'));
    if (!snap.exists()) {
      return {
        featuredIds: [],
        enabledSections: DEFAULT_HOMEPAGE_SECTIONS,
      };
    }
    return snap.data() as HomepageConfig;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveHomepageConfig(
  featuredIds: string[],
  enabledSections: string[]
): Promise<void> {
  const path = 'homepage_config/main';
  try {
    await setDoc(doc(db, 'homepage_config', 'main'), {
      featuredIds: featuredIds.slice(0, 20),
      enabledSections: enabledSections.slice(0, 15),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

// --- User Profiles & Preferences ---

export async function ensureUserProfile(user: User): Promise<UserProfile> {
  const path = `users/${user.uid}`;
  try {
    const refDoc = doc(db, 'users', user.uid);
    const snap = await getDoc(refDoc);
    if (snap.exists()) {
      return snap.data() as UserProfile;
    }
    const newProfile = {
      uid: user.uid,
      email: clampString(user.email || '', 254),
      displayName: clampString(user.displayName || user.email?.split('@')[0] || 'Member', 120),
      photoURL: sanitizeUrlOrEmpty(user.photoURL || '', 2048),
      role: 'member' as const,
      status: 'active' as const,
      preferences: DEFAULT_PREFERENCES,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(refDoc, newProfile);
    const createdSnap = await getDoc(refDoc);
    return createdSnap.data() as UserProfile;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function updateUserProfileSelf(
  uid: string,
  updates: { displayName?: string; preferences?: UserPreferences }
): Promise<void> {
  const path = `users/${uid}`;
  try {
    const payload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };
    if (typeof updates.displayName === 'string') {
      payload.displayName = clampString(updates.displayName, 120);
    }
    if (updates.preferences) {
      payload.preferences = {
        defaultPlaybackSpeed: Math.min(Math.max(updates.preferences.defaultPlaybackSpeed || 1, 0.25), 3),
        autoplayNext: Boolean(updates.preferences.autoplayNext),
        preferredQuality: clampString(updates.preferences.preferredQuality || 'auto', 20),
      };
    }
    await updateDoc(doc(db, 'users', uid), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function fetchAllUsersAdmin(): Promise<UserProfile[]> {
  const path = 'users';
  try {
    const snap = await getDocs(query(collection(db, 'users'), limit(100)));
    return snap.docs.map((d) => d.data() as UserProfile);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function updateUserStatusAdmin(
  uid: string,
  status: 'active' | 'suspended'
): Promise<void> {
  const path = `users/${uid}`;
  try {
    await updateDoc(doc(db, 'users', uid), {
      status,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

// --- User Library (Bookmarks, Favorites, Continue Watching, History) ---

export async function fetchUserLibrary(uid: string): Promise<UserLibraryEntry[]> {
  const path = `users/${uid}/library`;
  try {
    const snap = await getDocs(query(collection(db, 'users', uid, 'library'), limit(200)));
    return snap.docs.map((d) => d.data() as UserLibraryEntry);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function upsertUserLibraryEntry(
  uid: string,
  media: Pick<MediaItem, 'id' | 'title' | 'category' | 'thumbnailUrl'>,
  existingEntry: UserLibraryEntry | undefined,
  patch: Partial<
    Pick<
      UserLibraryEntry,
      | 'bookmarked'
      | 'favorited'
      | 'progressSeconds'
      | 'durationSeconds'
      | 'progressPercent'
      | 'lastEpisodeId'
      | 'lastPage'
      | 'completed'
    >
  > & { markWatched?: boolean }
): Promise<void> {
  const safeMediaId = media.id.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);
  const path = `users/${uid}/library/${safeMediaId}`;
  try {
    const docRef = doc(db, 'users', uid, 'library', safeMediaId);
    const merged = {
      mediaId: safeMediaId,
      mediaTitle: clampString(media.title, 200),
      mediaCategory: clampString(media.category, 40),
      thumbnailUrl: sanitizeUrlOrEmpty(media.thumbnailUrl, 2048),
      bookmarked: patch.bookmarked ?? existingEntry?.bookmarked ?? false,
      favorited: patch.favorited ?? existingEntry?.favorited ?? false,
      progressSeconds: Math.max(0, patch.progressSeconds ?? existingEntry?.progressSeconds ?? 0),
      durationSeconds: Math.max(0, patch.durationSeconds ?? existingEntry?.durationSeconds ?? 0),
      progressPercent: Math.min(
        100,
        Math.max(0, patch.progressPercent ?? existingEntry?.progressPercent ?? 0)
      ),
      lastEpisodeId: clampString(patch.lastEpisodeId ?? existingEntry?.lastEpisodeId ?? '', 128),
      lastPage: Math.max(0, Math.round(patch.lastPage ?? existingEntry?.lastPage ?? 0)),
      completed: patch.completed ?? existingEntry?.completed ?? false,
      lastWatchedAt: patch.markWatched
        ? serverTimestamp()
        : existingEntry?.lastWatchedAt ?? null,
      updatedAt: serverTimestamp(),
    };
    await setDoc(docRef, merged);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

// --- Search History ---

export async function fetchSearchHistory(uid: string): Promise<SearchHistoryEntry[]> {
  const path = `users/${uid}/search_history`;
  try {
    const q = query(
      collection(db, 'users', uid, 'search_history'),
      orderBy('createdAt', 'desc'),
      limit(20)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<SearchHistoryEntry, 'id'>) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function addSearchHistory(
  uid: string,
  queryText: string,
  category: string
): Promise<void> {
  const clean = clampString(queryText, 200);
  if (!clean) return;
  const entryId = generateSafeId('sh');
  const path = `users/${uid}/search_history/${entryId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'search_history', entryId), {
      query: clean,
      category: clampString(category, 40),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteSearchHistoryEntry(uid: string, entryId: string): Promise<void> {
  const path = `users/${uid}/search_history/${entryId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'search_history', entryId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// --- Jellyfin Integration Config ---

export async function fetchJellyfinConfig(uid: string): Promise<JellyfinConfig | null> {
  const path = `users/${uid}/integrations/jellyfin`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'integrations', 'jellyfin'));
    if (!snap.exists()) return null;
    return snap.data() as JellyfinConfig;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveJellyfinConfig(
  uid: string,
  config: Omit<JellyfinConfig, 'updatedAt'>
): Promise<void> {
  const path = `users/${uid}/integrations/jellyfin`;
  try {
    await setDoc(doc(db, 'users', uid, 'integrations', 'jellyfin'), {
      serverUrl: sanitizeUrlOrEmpty(config.serverUrl, 500) || clampString(config.serverUrl, 500),
      username: clampString(config.username, 120),
      jellyfinUserId: clampString(config.jellyfinUserId, 128),
      serverName: clampString(config.serverName, 120),
      connected: Boolean(config.connected),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function clearJellyfinConfig(uid: string): Promise<void> {
  const path = `users/${uid}/integrations/jellyfin`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'integrations', 'jellyfin'));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// --- Poster Upload (Firebase Storage) ---

export async function uploadPosterImage(file: File): Promise<string> {
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);
  const storageRef = ref(storage, `posters/${Date.now()}_${safeName}`);
  await uploadBytes(storageRef, file, { contentType: file.type || 'image/jpeg' });
  return getDownloadURL(storageRef);
}
