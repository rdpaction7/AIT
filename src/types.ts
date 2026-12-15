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
  streamRef: string;
  hasSubtitle: boolean;
  durationSeconds: number | null;
  authorOrCreator: string;
  featured: boolean;
  viewCount: number;
  imdbId?: string | null;
  tmdbId?: number | null;
  tmdbMediaType?: 'movie' | 'tv' | '';
  anilistId?: number | null;
  malId?: number | null;
  totalEpisodes?: number | null;
  createdBy: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  // Runtime-only fields for personal Jellyfin sessions (never stored publicly)
  isJellyfin?: boolean;
  jellyfinItemId?: string;
  jellyfinStreamUrl?: string;
}

export interface MediaSourceSecret {
  mediaUrl: string;
  embedUrl: string;
  universalUrl?: string;
  subtitleUrl: string;
  externalSourceId: string;
  updatedAt?: unknown;
}

export interface EpisodeItem {
  id: string;
  title: string;
  episodeNumber: number;
  seasonNumber: number;
  description: string;
  sourceType: MediaSourceType;
  streamRef: string;
  hasSubtitle: boolean;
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

export type ExternalSourceKind =
  | 'omdb_embed'
  | 'tmdb_embed'
  | 'embed'
  | 'direct_video'
  | 'audio'
  | 'pdf'
  | 'jellyfin'
  | 'provider';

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
  radioactiveEvent?: boolean;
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

export interface OmdbApiConfig {
  apiKey: string;
  apiKeys?: string[];
  endpoint: string;
}

export interface OmdbSearchResult {
  imdbId: string;
  title: string;
  releaseYear: number | null;
  posterUrl: string;
  mediaType: 'movie' | 'tv';
}

export interface OmdbSeasonSummary {
  seasonNumber: number;
  name: string;
}

export interface OmdbMediaDetails {
  imdbId: string;
  title: string;
  description: string;
  releaseYear: number | null;
  posterUrl: string;
  durationSeconds: number | null;
  authorOrCreator: string;
  category: MediaCategory;
  genres: string[];
  seasons: OmdbSeasonSummary[];
  totalSeasons: number;
  imdbRating?: string;
  mediaType: 'movie' | 'tv';
}

export interface OmdbEpisodePreview {
  episodeNumber: number;
  seasonNumber: number;
  title: string;
  description: string;
  durationSeconds: number | null;
  imdbId?: string;
}

export interface TmdbApiConfig {
  apiKey: string;
  endpoint: string;
  imageBaseUrl: string;
}

export interface TmdbSearchResult {
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  title: string;
  releaseYear: number | null;
  posterPath: string;
  overview: string;
  originalLanguage: string;
}

export interface TmdbSeasonSummary {
  seasonNumber: number;
  name: string;
  episodeCount: number;
}

export interface TmdbMediaDetails {
  tmdbId: number;
  tmdbMediaType: 'movie' | 'tv';
  title: string;
  description: string;
  releaseYear: number | null;
  posterPath: string;
  backdropPath: string;
  durationSeconds: number | null;
  authorOrCreator: string;
  category: MediaCategory;
  genres: string[];
  seasons: TmdbSeasonSummary[];
}

export interface TmdbEpisodePreview {
  episodeNumber: number;
  seasonNumber: number;
  title: string;
  description: string;
  durationSeconds: number | null;
}

export interface StreamProbeResult {
  status: 'ready' | 'error';
  sessionId?: string;
  streamUrl?: string;
  subtitleUrl?: string;
  inlinePlaylist?: string;
  inlineSubtitleVtt?: string;
  directBrowser?: boolean;
  disableSessionHeartbeat?: boolean;
  format?: string;
  rangeSupported?: boolean;
  transcoded?: boolean;
  seekSupported?: boolean;
  durationSeconds?: number | null;
  forcedAttachment?: boolean;
  contentType?: string;
  totalBytes?: number | null;
  hasSubtitle?: boolean;
  embedUrl?: string;
  streamRef?: string;
  playbackTicket?: string;
  pauseTimeoutSeconds?: number;
  language?: string;
  availableLanguages?: string[];
  error?: string;
  errorCode?: string;
  requiresPremium?: boolean;
  requiredTierId?: string;
  requiredTierName?: string;
}

export interface SeasonEpisodesResponse {
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  totalSeasons: number;
  seasons: Array<{
    seasonNumber: number;
    name: string;
    episodeCount: number;
  }>;
  activeSeason: number;
  episodes: Array<{
    episodeNumber: number;
    seasonNumber: number;
    title: string;
    description: string;
    durationSeconds: number | null;
  }>;
}

export type TierValidityUnit = 'hours' | 'days';
export type TierAccessScope = 'all' | 'custom';

export interface PremiumTier {
  id: string;
  name: string;
  description: string;
  badge: string;
  color: string;
  icon: string;
  adsRequired: number;
  validityDuration: number;
  validityUnit: TierValidityUnit;
  validityHours: number;
  maxProfiles: number;
  dailyShowLimit: number; // 0 = unlimited
  order: number;
  enabled: boolean;
  accessScope: TierAccessScope;
  includedMediaIds: string[];
  excludedMediaIds: string[];
  includedEpisodeIds: string[];
  maxMovies?: number | null;
  maxSeries?: number | null;
  maxEpisodes?: number | null;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type EntitlementStatus = 'active' | 'expired' | 'revoked';

export interface UserEntitlement {
  id?: string;
  userId: string;
  tierId: string;
  tierName: string;
  tierBadge: string;
  tierColor?: string;
  status: EntitlementStatus;
  grantedBy: 'ads' | 'admin' | 'system';
  activatedAt?: unknown;
  expiresAt: number; // epoch ms
  adsCompleted: number;
  pendingTierId?: string;
  updatedAt?: unknown;
}

export interface UserDailyUsage {
  userId: string;
  dateKey: string; // YYYY-MM-DD
  showsCount: number;
  movieCount: number;
  episodeCount: number;
  viewedMediaIds: string[];
  lastResetAt?: unknown;
  updatedAt?: unknown;
}

export interface SubProfile {
  id: string;
  name: string;
  avatar: string;
  isKids: boolean;
  isPrimary: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface PremiumGlobalSettings {
  resetHourUtc: number; // 0-23
  adProviderEnabled: boolean;
  adProviderName: string;
  adDurationSeconds: number;
  freeTierDailyShowLimit: number;
  freeTierMaxProfiles: number;
  updatedAt?: unknown;
}

export interface AdSessionInfo {
  sessionId: string;
  adSessionToken: string;
  tierId: string;
  provider: string;
  durationSeconds: number;
  adsRemaining: number;
  adsCompleted: number;
  adsRequired: number;
}

export type ActiveTab = 'home' | 'explore' | 'bookmarks' | 'library' | 'premium' | 'profile';

export type AppView =
  | { name: 'tab'; tab: ActiveTab }
  | { name: 'category'; category: MediaCategory | 'videos'; initialGenre?: string }
  | { name: 'detail'; mediaId: string }
  | { name: 'player'; mediaId: string; episodeId?: string }
  | { name: 'admin'; subSection?: string }
  | { name: 'privacy' }
  | { name: 'terms' };
