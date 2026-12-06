export type MediaCategory = 'movie' | 'tv_show' | 'anime' | 'music' | 'course' | 'pdf';

export type TopFilterPill = 'all' | 'videos' | 'music' | 'courses' | 'pdfs';

export type MediaSourceType = 'direct' | 'embed' | 'pdf' | 'jellyfin';

export interface MediaItem {
  id: string;
  title: string;
  description: string;
  category: MediaCategory;
  genres: string[];
  releaseYear: number | null;
  thumbnailUrl: string;
  sourceType: MediaSourceType;
  mediaUrl: string;
  embedUrl: string;
  subtitleUrl: string;
  durationSeconds: number | null;
  authorOrCreator: string;
  featured: boolean;
  viewCount: number;
  externalSourceId?: string;
  createdBy: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  // Optional runtime-only Jellyfin fields
  isJellyfin?: boolean;
  jellyfinItemId?: string;
}

export interface EpisodeItem {
  id: string;
  title: string;
  episodeNumber: number;
  seasonNumber: number;
  description: string;
  sourceType: MediaSourceType;
  mediaUrl: string;
  embedUrl: string;
  subtitleUrl: string;
  durationSeconds: number | null;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CategoryItem {
  id: string;
  name: string;
  slug: string;
  mediaType: 'all' | MediaCategory;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type ExternalSourceKind = 'embed' | 'direct_video' | 'audio' | 'pdf' | 'jellyfin' | 'provider';

export interface ExternalSource {
  id: string;
  name: string;
  baseUrl: string;
  sourceKind: ExternalSourceKind;
  enabled: boolean;
  notes: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface HomepageConfig {
  featuredIds: string[];
  enabledSections: string[];
  updatedAt?: unknown;
}

export interface UserPreferences {
  defaultPlaybackSpeed: number;
  autoplayNext: boolean;
  preferredQuality: string;
}

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  photoURL: string;
  role: 'member' | 'admin';
  status: 'active' | 'suspended';
  preferences: UserPreferences;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface UserLibraryEntry {
  mediaId: string;
  mediaTitle: string;
  mediaCategory: string;
  thumbnailUrl: string;
  bookmarked: boolean;
  favorited: boolean;
  progressSeconds: number;
  durationSeconds: number;
  progressPercent: number;
  lastEpisodeId: string;
  lastPage: number;
  completed: boolean;
  lastWatchedAt?: unknown;
  updatedAt?: unknown;
}

export interface SearchHistoryEntry {
  id: string;
  query: string;
  category: string;
  createdAt?: unknown;
}

export interface JellyfinConfig {
  serverUrl: string;
  username: string;
  jellyfinUserId: string;
  serverName: string;
  connected: boolean;
  updatedAt?: unknown;
}

export interface JellyfinSession {
  serverUrl: string;
  username: string;
  jellyfinUserId: string;
  serverName: string;
  accessToken: string;
}

export interface NvidiaAiConfig {
  apiKey: string;
  endpoint: string;
  model: string;
}

export type ActiveTab = 'home' | 'explore' | 'bookmarks' | 'library' | 'profile';

export type AppView =
  | { name: 'tab'; tab: ActiveTab }
  | { name: 'category'; category: MediaCategory | 'videos' }
  | { name: 'detail'; mediaId: string }
  | { name: 'player'; mediaId: string; episodeId?: string }
  | { name: 'admin' };
