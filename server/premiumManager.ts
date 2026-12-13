import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type {
  PremiumTier,
  PremiumGlobalSettings,
  UserEntitlement,
  UserDailyUsage,
  SubProfile,
} from '../src/types';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IS_SERVERLESS = Boolean(
  process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NOW_REGION
);
const DATA_DIR = IS_SERVERLESS
  ? path.join(os.tmpdir(), 'luffi-data')
  : path.resolve(__dirname, '..', 'data');
const STORE_FILE = path.join(DATA_DIR, 'premium_data.json');

const AD_SESSION_SECRET = process.env.AD_SESSION_SECRET || 'luffi-super-secure-ad-hmac-2026';

interface AdSessionRecord {
  sessionId: string;
  userId: string;
  tierId: string;
  nonce: string;
  provider: string;
  createdAt: number;
  expectedDurationSeconds: number;
  verified: boolean;
}

interface PremiumStoreData {
  tiers: Record<string, PremiumTier>;
  settings: PremiumGlobalSettings;
  entitlements: Record<string, UserEntitlement>;
  dailyUsage: Record<string, Record<string, UserDailyUsage>>;
  profiles: Record<string, SubProfile[]>;
  adSessions: Record<string, AdSessionRecord>;
  totalAdsWatched: number;
}

const DEFAULT_SETTINGS: PremiumGlobalSettings = {
  resetHourUtc: 0,
  adProviderEnabled: true,
  adProviderName: 'Luffi Verified Ad Network',
  adDurationSeconds: 15,
  freeTierDailyShowLimit: 3,
  freeTierMaxProfiles: 1,
  updatedAt: new Date().toISOString(),
};

const DEFAULT_TIERS: Record<string, PremiumTier> = {
  tier_gold: {
    id: 'tier_gold',
    name: 'Luffi Gold Pass',
    description: 'Unlock full catalog access, HD streams, and up to 3 device profiles for 24 hours by watching 3 verified ads.',
    badge: 'GOLD',
    color: '#EAB308',
    icon: 'Crown',
    adsRequired: 3,
    validityDuration: 1,
    validityUnit: 'days',
    validityHours: 24,
    maxProfiles: 3,
    dailyShowLimit: 12,
    order: 1,
    enabled: true,
    accessScope: 'all',
    includedMediaIds: [],
    excludedMediaIds: [],
    includedEpisodeIds: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  tier_vip: {
    id: 'tier_vip',
    name: 'Luffi VIP Pass',
    description: 'Unlimited viewing across movies, series, and masterclasses with 6 family profiles for 3 days.',
    badge: 'VIP',
    color: '#A855F7',
    icon: 'Sparkles',
    adsRequired: 5,
    validityDuration: 3,
    validityUnit: 'days',
    validityHours: 72,
    maxProfiles: 6,
    dailyShowLimit: 0,
    order: 2,
    enabled: true,
    accessScope: 'all',
    includedMediaIds: [],
    excludedMediaIds: [],
    includedEpisodeIds: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  tier_cinema: {
    id: 'tier_cinema',
    name: 'Cinema Explorer Pass',
    description: 'Watch 1 quick verified ad to unlock 6 hours of movie playback and 2 profiles.',
    badge: 'CINEMA',
    color: '#3B82F6',
    icon: 'Film',
    adsRequired: 1,
    validityDuration: 6,
    validityUnit: 'hours',
    validityHours: 6,
    maxProfiles: 2,
    dailyShowLimit: 5,
    order: 3,
    enabled: true,
    accessScope: 'all',
    includedMediaIds: [],
    excludedMediaIds: [],
    includedEpisodeIds: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
};

class PremiumManager {
  private data: PremiumStoreData;
  private saveDebounceTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.data = this.loadStore();
  }

  private loadStore(): PremiumStoreData {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      if (fs.existsSync(STORE_FILE)) {
        const raw = fs.readFileSync(STORE_FILE, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PremiumStoreData>;
        return {
          tiers: parsed.tiers && Object.keys(parsed.tiers).length > 0 ? parsed.tiers : { ...DEFAULT_TIERS },
          settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
          entitlements: parsed.entitlements || {},
          dailyUsage: parsed.dailyUsage || {},
          profiles: parsed.profiles || {},
          adSessions: parsed.adSessions || {},
          totalAdsWatched: parsed.totalAdsWatched || 0,
        };
      }
    } catch (err) {
      console.warn('Failed to read premium_data.json, initializing fresh store:', err);
    }

    const initial: PremiumStoreData = {
      tiers: { ...DEFAULT_TIERS },
      settings: { ...DEFAULT_SETTINGS },
      entitlements: {},
      dailyUsage: {},
      profiles: {},
      adSessions: {},
      totalAdsWatched: 0,
    };
    this.persist(initial);
    return initial;
  }

  private persist(dataToSave?: PremiumStoreData) {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      fs.writeFileSync(STORE_FILE, JSON.stringify(dataToSave || this.data, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to write premium_data.json:', err);
    }
  }

  private scheduleSave() {
    if (this.saveDebounceTimer) clearTimeout(this.saveDebounceTimer);
    this.saveDebounceTimer = setTimeout(() => {
      this.persist();
      this.saveDebounceTimer = null;
    }, 200);
  }

  // --- Date Key Helper for Daily Quotas ---
  public getDateKey(resetHourUtc = 0): string {
    const now = new Date();
    // Shift by resetHourUtc
    const adjusted = new Date(now.getTime() - resetHourUtc * 3600000);
    return adjusted.toISOString().slice(0, 10);
  }

  // --- Tiers CRUD ---
  public getTiers(includeDisabled = false): PremiumTier[] {
    const list = Object.values(this.data.tiers);
    const filtered = includeDisabled ? list : list.filter((t) => t.enabled);
    return filtered.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  public getTier(tierId: string): PremiumTier | null {
    return this.data.tiers[tierId] || null;
  }

  public saveTier(tier: PremiumTier): PremiumTier {
    const now = new Date().toISOString();
    const id = tier.id || `tier_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const validityHours =
      tier.validityUnit === 'days'
        ? Number(tier.validityDuration || 1) * 24
        : Number(tier.validityDuration || 1);

    const updated: PremiumTier = {
      ...tier,
      id,
      validityHours,
      createdAt: tier.createdAt || now,
      updatedAt: now,
      includedMediaIds: Array.isArray(tier.includedMediaIds) ? tier.includedMediaIds : [],
      excludedMediaIds: Array.isArray(tier.excludedMediaIds) ? tier.excludedMediaIds : [],
      includedEpisodeIds: Array.isArray(tier.includedEpisodeIds) ? tier.includedEpisodeIds : [],
    };

    this.data.tiers[id] = updated;
    this.scheduleSave();
    return updated;
  }

  public deleteTier(tierId: string): boolean {
    if (this.data.tiers[tierId]) {
      delete this.data.tiers[tierId];
      this.scheduleSave();
      return true;
    }
    return false;
  }

  // --- Settings ---
  public getSettings(): PremiumGlobalSettings {
    return this.data.settings;
  }

  public updateSettings(partial: Partial<PremiumGlobalSettings>): PremiumGlobalSettings {
    this.data.settings = {
      ...this.data.settings,
      ...partial,
      updatedAt: new Date().toISOString(),
    };
    this.scheduleSave();
    return this.data.settings;
  }

  // --- Entitlements ---
  public getUserEntitlement(userId: string): UserEntitlement | null {
    if (!userId) return null;
    const ent = this.data.entitlements[userId];
    if (!ent) return null;

    // Check expiration
    if (ent.status === 'active' && ent.expiresAt > 0 && Date.now() >= ent.expiresAt) {
      ent.status = 'expired';
      ent.updatedAt = new Date().toISOString();
      this.scheduleSave();
    }
    return ent;
  }

  public grantUserEntitlement(
    userId: string,
    tierId: string,
    grantedBy: 'ads' | 'admin' | 'system' = 'admin',
    customDurationHours?: number
  ): UserEntitlement {
    const tier = this.getTier(tierId);
    if (!tier) throw new Error(`Tier not found: ${tierId}`);

    const hours = customDurationHours && customDurationHours > 0 ? customDurationHours : tier.validityHours;
    const now = new Date();
    const expiresAt = Date.now() + hours * 3600 * 1000;

    const entitlement: UserEntitlement = {
      id: tierId,
      userId,
      tierId,
      tierName: tier.name,
      tierBadge: tier.badge,
      tierColor: tier.color,
      status: 'active',
      grantedBy,
      activatedAt: now.toISOString(),
      expiresAt,
      adsCompleted: tier.adsRequired,
      updatedAt: now.toISOString(),
    };

    this.data.entitlements[userId] = entitlement;
    this.scheduleSave();
    return entitlement;
  }

  public extendUserEntitlement(userId: string, additionalHours: number): UserEntitlement {
    const ent = this.getUserEntitlement(userId);
    if (!ent) throw new Error('User has no active entitlement to extend.');

    const base = ent.status === 'active' && ent.expiresAt > Date.now() ? ent.expiresAt : Date.now();
    ent.expiresAt = base + additionalHours * 3600 * 1000;
    ent.status = 'active';
    ent.updatedAt = new Date().toISOString();
    this.scheduleSave();
    return ent;
  }

  public revokeUserEntitlement(userId: string): boolean {
    const ent = this.getUserEntitlement(userId);
    if (ent) {
      ent.status = 'revoked';
      ent.updatedAt = new Date().toISOString();
      this.scheduleSave();
      return true;
    }
    return false;
  }

  // --- Daily Usage Quotas ---
  public getUserDailyUsage(userId: string): { usage: UserDailyUsage; limit: number; remaining: number } {
    const dateKey = this.getDateKey(this.data.settings.resetHourUtc);
    if (!this.data.dailyUsage[userId]) {
      this.data.dailyUsage[userId] = {};
    }

    if (!this.data.dailyUsage[userId][dateKey]) {
      this.data.dailyUsage[userId][dateKey] = {
        userId,
        dateKey,
        showsCount: 0,
        movieCount: 0,
        episodeCount: 0,
        viewedMediaIds: [],
        updatedAt: new Date().toISOString(),
      };
    }

    const usage = this.data.dailyUsage[userId][dateKey];
    const ent = this.getUserEntitlement(userId);
    let limit = this.data.settings.freeTierDailyShowLimit;

    if (ent && ent.status === 'active') {
      const tier = this.getTier(ent.tierId);
      if (tier) {
        limit = tier.dailyShowLimit; // 0 = unlimited
      }
    }

    const remaining = limit === 0 ? 9999 : Math.max(0, limit - usage.showsCount);
    return { usage, limit, remaining };
  }

  public checkDailyQuota(userId: string, mediaId: string): { allowed: boolean; error?: string } {
    const { usage, limit } = this.getUserDailyUsage(userId);
    const alreadyViewedToday = usage.viewedMediaIds.includes(mediaId);
    if (limit > 0 && usage.showsCount >= limit && !alreadyViewedToday) {
      return {
        allowed: false,
        error: `Daily viewing limit reached (${limit} shows/day). Upgrade tier or wait for reset at ${this.data.settings.resetHourUtc}:00 UTC.`,
      };
    }
    return { allowed: true };
  }

  public recordMediaPlayback(
    userId: string,
    mediaId: string,
    mediaCategory?: string
  ): { allowed: boolean; remaining: number; error?: string } {
    const { usage, limit, remaining } = this.getUserDailyUsage(userId);

    // If already watched this exact media today, don't count twice against daily quota
    const alreadyViewedToday = usage.viewedMediaIds.includes(mediaId);

    if (limit > 0 && usage.showsCount >= limit && !alreadyViewedToday) {
      return {
        allowed: false,
        remaining: 0,
        error: `Daily viewing limit reached (${limit} shows/day). Upgrade tier or wait for reset at ${this.data.settings.resetHourUtc}:00 UTC.`,
      };
    }

    if (!alreadyViewedToday) {
      usage.showsCount += 1;
      usage.viewedMediaIds.push(mediaId);
      if (mediaCategory === 'movie') usage.movieCount += 1;
      else usage.episodeCount += 1;
      usage.updatedAt = new Date().toISOString();
      this.scheduleSave();
    }

    const newRemaining = limit === 0 ? 9999 : Math.max(0, limit - usage.showsCount);
    return { allowed: true, remaining: newRemaining };
  }

  // --- Content Access Check ---
  public checkContentAccess(
    mediaId: string,
    category: string,
    episodeId: string | undefined,
    userId?: string
  ): { allowed: boolean; reason?: string; requiredTier?: PremiumTier } {
    const tiers = this.getTiers(false);
    const ent = userId ? this.getUserEntitlement(userId) : null;
    const activeTier = ent && ent.status === 'active' ? this.getTier(ent.tierId) : null;

    // Check if any tier specifically restricts or custom-scopes this media
    // If a media is explicitly marked in a tier with accessScope='custom':
    for (const tier of tiers) {
      if (tier.accessScope === 'custom') {
        const isIncluded =
          tier.includedMediaIds.includes(mediaId) ||
          (episodeId && tier.includedEpisodeIds.includes(episodeId));
        const isExcluded = tier.excludedMediaIds.includes(mediaId);

        if (isIncluded && !isExcluded) {
          // This piece of content is assigned to this custom tier!
          // Does the user have this tier?
          if (!activeTier || (activeTier.id !== tier.id && activeTier.order < tier.order)) {
            return {
              allowed: false,
              reason: `Exclusive to ${tier.name}. Unlock with ${tier.adsRequired} ads.`,
              requiredTier: tier,
            };
          }
        }
      }
    }

    // Check active tier exclusions if user is on an active tier
    if (activeTier && activeTier.excludedMediaIds.includes(mediaId)) {
      return {
        allowed: false,
        reason: `This title is excluded from the ${activeTier.name} tier.`,
      };
    }

    return { allowed: true };
  }

  // --- Rewarded Ad Verification Engine ---
  public createAdSession(
    userId: string,
    tierId: string
  ): {
    sessionId: string;
    nonce: string;
    durationSeconds: number;
    provider: string;
    sessionToken: string;
  } {
    if (!this.data.settings.adProviderEnabled) {
      throw new Error('Rewarded ad provider is currently offline. Tiers cannot be unlocked.');
    }

    const tier = this.getTier(tierId);
    if (!tier || !tier.enabled) {
      throw new Error('Selected tier is not available.');
    }

    const sessionId = `ad_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const nonce = crypto.randomBytes(16).toString('hex');
    const createdAt = Date.now();
    const durationSeconds = this.data.settings.adDurationSeconds || 15;
    const provider = this.data.settings.adProviderName || 'Luffi Ad Network';

    // Store session record
    const record: AdSessionRecord = {
      sessionId,
      userId,
      tierId,
      nonce,
      provider,
      createdAt,
      expectedDurationSeconds: durationSeconds,
      verified: false,
    };
    this.data.adSessions[sessionId] = record;
    this.scheduleSave();

    // Create HMAC signed session token
    const payload = `${sessionId}|${userId}|${tierId}|${nonce}|${createdAt}|${durationSeconds}`;
    const hmac = crypto.createHmac('sha256', AD_SESSION_SECRET).update(payload).digest('base64url');
    const sessionToken = `ad1.${Buffer.from(payload).toString('base64url')}.${hmac}`;

    return {
      sessionId,
      nonce,
      durationSeconds,
      provider,
      sessionToken,
    };
  }

  public verifyAdSession(
    userId: string,
    sessionToken: string,
    clientElapsedSeconds: number
  ): {
    success: boolean;
    adsCompleted: number;
    adsRequired: number;
    tierUnlocked: boolean;
    entitlement?: UserEntitlement;
    error?: string;
  } {
    if (!this.data.settings.adProviderEnabled) {
      return { success: false, adsCompleted: 0, adsRequired: 0, tierUnlocked: false, error: 'Ad provider is disabled.' };
    }

    try {
      const parts = sessionToken.split('.');
      if (parts.length !== 3 || parts[0] !== 'ad1') {
        return { success: false, adsCompleted: 0, adsRequired: 0, tierUnlocked: false, error: 'Invalid ad token structure.' };
      }

      const rawPayload = Buffer.from(parts[1], 'base64url').toString('utf8');
      const expectedHmac = crypto.createHmac('sha256', AD_SESSION_SECRET).update(rawPayload).digest('base64url');
      if (parts[2] !== expectedHmac) {
        return { success: false, adsCompleted: 0, adsRequired: 0, tierUnlocked: false, error: 'Cryptographic ad signature verification failed.' };
      }

      const [sessionId, tokenUid, tierId, nonce, createdAtStr, durationStr] = rawPayload.split('|');
      if (tokenUid !== userId) {
        return { success: false, adsCompleted: 0, adsRequired: 0, tierUnlocked: false, error: 'Token user mismatch.' };
      }

      const session = this.data.adSessions[sessionId];
      if (!session) {
        return { success: false, adsCompleted: 0, adsRequired: 0, tierUnlocked: false, error: 'Ad session not found or already verified.' };
      }

      if (session.verified) {
        return { success: false, adsCompleted: 0, adsRequired: 0, tierUnlocked: false, error: 'Ad session has already been redeemed.' };
      }

      const createdAt = Number(createdAtStr);
      const expectedDuration = Number(durationStr);
      const now = Date.now();
      const actualElapsedSeconds = (now - createdAt) / 1000;

      // Anti-tamper: user must have waited at least expectedDuration - 1.5 seconds tolerance
      if (actualElapsedSeconds < expectedDuration - 1.5 || clientElapsedSeconds < expectedDuration - 1.5) {
        return {
          success: false,
          adsCompleted: 0,
          adsRequired: 0,
          tierUnlocked: false,
          error: `Ad watched too quickly (${Math.floor(actualElapsedSeconds)}s). Full completion required.`,
        };
      }

      // Mark session verified to prevent replay attacks
      session.verified = true;
      this.data.totalAdsWatched += 1;

      const tier = this.getTier(tierId);
      if (!tier) {
        return { success: false, adsCompleted: 0, adsRequired: 0, tierUnlocked: false, error: 'Tier not found.' };
      }

      // Update user ad progress
      let ent = this.getUserEntitlement(userId);
      let currentCompleted = 0;

      if (ent && ent.pendingTierId === tierId) {
        currentCompleted = (ent.adsCompleted || 0) + 1;
      } else {
        currentCompleted = 1;
      }

      let tierUnlocked = false;
      let finalEntitlement: UserEntitlement;

      if (currentCompleted >= tier.adsRequired) {
        // Unlock Tier!
        tierUnlocked = true;
        finalEntitlement = this.grantUserEntitlement(userId, tierId, 'ads');
      } else {
        // Save intermediate progress
        finalEntitlement = {
          id: tierId,
          userId,
          tierId,
          tierName: tier.name,
          tierBadge: tier.badge,
          tierColor: tier.color,
          status: 'expired', // Not active yet
          grantedBy: 'ads',
          expiresAt: 0,
          adsCompleted: currentCompleted,
          pendingTierId: tierId,
          updatedAt: new Date().toISOString(),
        };
        this.data.entitlements[userId] = finalEntitlement;
      }

      this.scheduleSave();
      return {
        success: true,
        adsCompleted: currentCompleted,
        adsRequired: tier.adsRequired,
        tierUnlocked,
        entitlement: finalEntitlement,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Ad verification error.';
      return { success: false, adsCompleted: 0, adsRequired: 0, tierUnlocked: false, error: msg };
    }
  }

  // --- Multi-Profiles Bounded by Tier Limits ---
  public getUserProfiles(userId: string): SubProfile[] {
    if (!this.data.profiles[userId]) {
      // Initialize with primary profile
      const primary: SubProfile = {
        id: 'primary',
        name: 'Main Profile',
        avatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150',
        isKids: false,
        isPrimary: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      this.data.profiles[userId] = [primary];
      this.scheduleSave();
    }
    return this.data.profiles[userId];
  }

  public getMaxProfilesForUser(userId: string): number {
    const ent = this.getUserEntitlement(userId);
    if (ent && ent.status === 'active') {
      const tier = this.getTier(ent.tierId);
      if (tier && tier.maxProfiles) return tier.maxProfiles;
    }
    return this.data.settings.freeTierMaxProfiles || 1;
  }

  public addUserProfile(
    userId: string,
    profileData: { name: string; avatar?: string; isKids?: boolean }
  ): { success: boolean; profile?: SubProfile; error?: string } {
    const existing = this.getUserProfiles(userId);
    const maxAllowed = this.getMaxProfilesForUser(userId);

    if (existing.length >= maxAllowed) {
      return {
        success: false,
        error: `Maximum profiles reached (${existing.length}/${maxAllowed}). Upgrade tier to add more profiles.`,
      };
    }

    const newProfile: SubProfile = {
      id: `prof_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      name: profileData.name.trim() || 'Profile',
      avatar: profileData.avatar || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150',
      isKids: Boolean(profileData.isKids),
      isPrimary: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    existing.push(newProfile);
    this.data.profiles[userId] = existing;
    this.scheduleSave();
    return { success: true, profile: newProfile };
  }

  public deleteUserProfile(userId: string, profileId: string): { success: boolean; error?: string } {
    const existing = this.getUserProfiles(userId);
    const target = existing.find((p) => p.id === profileId);
    if (!target) return { success: false, error: 'Profile not found.' };
    if (target.isPrimary) return { success: false, error: 'Primary profile cannot be deleted.' };

    this.data.profiles[userId] = existing.filter((p) => p.id !== profileId);
    this.scheduleSave();
    return { success: true };
  }

  // --- Admin Stats & User Overview ---
  public getAdminStats() {
    const tiers = this.getTiers(true);
    const activeEntitlements = Object.values(this.data.entitlements).filter(
      (e) => e.status === 'active' && (e.expiresAt === 0 || e.expiresAt > Date.now())
    );

    return {
      totalTiers: tiers.length,
      activeTiers: tiers.filter((t) => t.enabled).length,
      totalAdsWatched: this.data.totalAdsWatched,
      activeEntitlementsCount: activeEntitlements.length,
      totalUsersWithProfiles: Object.keys(this.data.profiles).length,
      settings: this.data.settings,
    };
  }

  public getAllEntitlements(): UserEntitlement[] {
    return Object.values(this.data.entitlements);
  }
}

export const premiumManager = new PremiumManager();
