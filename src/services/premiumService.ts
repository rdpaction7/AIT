import { auth } from '../lib/firebase';
import type {
  PremiumTier,
  PremiumGlobalSettings,
  UserEntitlement,
  SubProfile,
  MediaItem,
} from '../types';

async function getAuthHeader(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) return {};
  try {
    const token = await user.getIdToken();
    return { Authorization: `Bearer ${token}` };
  } catch {
    return {};
  }
}

// --- Public / Member API ---

export async function fetchPremiumTiers(all = false): Promise<PremiumTier[]> {
  try {
    const authHeaders = await getAuthHeader();
    const query = all ? '?all=true' : '';
    const res = await fetch(`/api/premium/tiers${query}`, {
      headers: { ...authHeaders },
    });
    if (!res.ok) throw new Error('Failed to load premium tiers.');
    const data = (await res.json()) as { tiers: PremiumTier[] };
    return data.tiers || [];
  } catch (err) {
    console.error('Error fetching tiers:', err);
    return [];
  }
}

export async function fetchPremiumSettings(): Promise<PremiumGlobalSettings | null> {
  try {
    const res = await fetch('/api/premium/settings');
    if (!res.ok) throw new Error('Failed to load premium settings.');
    return (await res.json()) as PremiumGlobalSettings;
  } catch (err) {
    console.error('Error fetching settings:', err);
    return null;
  }
}

export interface UserEntitlementData {
  entitlement: UserEntitlement | null;
  dailyUsage: {
    userId: string;
    dateKey: string;
    showsCount: number;
    movieCount: number;
    episodeCount: number;
    viewedMediaIds: string[];
    limit: number;
    remainingShows: number;
  };
  maxProfiles: number;
  profilesCount: number;
}

export async function fetchUserEntitlement(): Promise<UserEntitlementData | null> {
  const authHeaders = await getAuthHeader();
  if (!authHeaders.Authorization) return null;

  try {
    const res = await fetch('/api/premium/entitlement', {
      headers: { ...authHeaders },
    });
    if (!res.ok) return null;
    return (await res.json()) as UserEntitlementData;
  } catch (err) {
    console.error('Error fetching user entitlement:', err);
    return null;
  }
}

export interface AdInitiateResponse {
  sessionId: string;
  nonce: string;
  durationSeconds: number;
  provider: string;
  sessionToken: string;
}

export async function initiateAdSession(tierId: string): Promise<AdInitiateResponse> {
  const authHeaders = await getAuthHeader();
  if (!authHeaders.Authorization) {
    throw new Error('Please sign in to watch verified ads and unlock premium tiers.');
  }

  const res = await fetch('/api/premium/ad/initiate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify({ tierId }),
  });

  const data = (await res.json()) as { error?: string } & AdInitiateResponse;
  if (!res.ok) {
    throw new Error(data.error || 'Ad network currently unavailable.');
  }

  return data;
}

export interface AdVerifyResponse {
  success: boolean;
  adsCompleted: number;
  adsRequired: number;
  tierUnlocked: boolean;
  entitlement?: UserEntitlement;
  error?: string;
}

export async function verifyAdSession(sessionToken: string, elapsedSeconds: number): Promise<AdVerifyResponse> {
  const authHeaders = await getAuthHeader();
  if (!authHeaders.Authorization) {
    throw new Error('Authentication required.');
  }

  const res = await fetch('/api/premium/ad/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify({ sessionToken, elapsedSeconds }),
  });

  const data = (await res.json()) as AdVerifyResponse;
  if (!res.ok) {
    throw new Error(data.error || 'Failed to verify ad session.');
  }

  return data;
}

export async function fetchUserProfiles(): Promise<{ profiles: SubProfile[]; maxProfiles: number }> {
  const authHeaders = await getAuthHeader();
  if (!authHeaders.Authorization) {
    return { profiles: [], maxProfiles: 1 };
  }

  try {
    const res = await fetch('/api/premium/profiles', {
      headers: { ...authHeaders },
    });
    if (!res.ok) return { profiles: [], maxProfiles: 1 };
    return (await res.json()) as { profiles: SubProfile[]; maxProfiles: number };
  } catch {
    return { profiles: [], maxProfiles: 1 };
  }
}

export async function addUserProfile(
  name: string,
  avatar?: string,
  isKids = false
): Promise<SubProfile> {
  const authHeaders = await getAuthHeader();
  const res = await fetch('/api/premium/profiles', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify({ name, avatar, isKids }),
  });

  const data = (await res.json()) as { error?: string } & SubProfile;
  if (!res.ok) throw new Error(data.error || 'Failed to add profile.');
  return data;
}

export async function deleteUserProfile(profileId: string): Promise<void> {
  const authHeaders = await getAuthHeader();
  const res = await fetch(`/api/premium/profiles/${encodeURIComponent(profileId)}`, {
    method: 'DELETE',
    headers: { ...authHeaders },
  });
  if (!res.ok) {
    const data = (await res.json()) as { error?: string };
    throw new Error(data.error || 'Failed to delete profile.');
  }
}

// --- Admin Controls ---

export async function adminSaveTier(tier: Partial<PremiumTier>): Promise<PremiumTier> {
  const authHeaders = await getAuthHeader();
  const method = tier.id ? 'PUT' : 'POST';
  const url = tier.id ? `/api/premium/admin/tiers/${tier.id}` : '/api/premium/admin/tiers';

  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify(tier),
  });

  const data = (await res.json()) as { error?: string } & PremiumTier;
  if (!res.ok) throw new Error(data.error || 'Failed to save tier.');
  return data;
}

export async function adminDeleteTier(tierId: string): Promise<void> {
  const authHeaders = await getAuthHeader();
  const res = await fetch(`/api/premium/admin/tiers/${encodeURIComponent(tierId)}`, {
    method: 'DELETE',
    headers: { ...authHeaders },
  });
  if (!res.ok) {
    const data = (await res.json()) as { error?: string };
    throw new Error(data.error || 'Failed to delete tier.');
  }
}

export async function adminUpdateSettings(settings: Partial<PremiumGlobalSettings>): Promise<PremiumGlobalSettings> {
  const authHeaders = await getAuthHeader();
  const res = await fetch('/api/premium/admin/settings', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify(settings),
  });

  const data = (await res.json()) as { error?: string } & PremiumGlobalSettings;
  if (!res.ok) throw new Error(data.error || 'Failed to update settings.');
  return data;
}

export async function adminGrantEntitlement(
  userId: string,
  tierId: string,
  durationHours?: number
): Promise<UserEntitlement> {
  const authHeaders = await getAuthHeader();
  const res = await fetch('/api/premium/admin/grant', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify({ userId, tierId, durationHours }),
  });

  const data = (await res.json()) as { error?: string } & UserEntitlement;
  if (!res.ok) throw new Error(data.error || 'Failed to grant entitlement.');
  return data;
}

export async function adminRevokeEntitlement(userId: string): Promise<void> {
  const authHeaders = await getAuthHeader();
  const res = await fetch('/api/premium/admin/revoke', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify({ userId }),
  });

  if (!res.ok) {
    const data = (await res.json()) as { error?: string };
    throw new Error(data.error || 'Failed to revoke entitlement.');
  }
}

export async function adminFetchStats() {
  const authHeaders = await getAuthHeader();
  const res = await fetch('/api/premium/admin/stats', {
    headers: { ...authHeaders },
  });
  if (!res.ok) throw new Error('Failed to fetch admin stats.');
  return res.json();
}

export async function adminFetchUsers(): Promise<UserEntitlement[]> {
  const authHeaders = await getAuthHeader();
  const res = await fetch('/api/premium/admin/users', {
    headers: { ...authHeaders },
  });
  if (!res.ok) throw new Error('Failed to fetch premium users.');
  const data = (await res.json()) as { entitlements: UserEntitlement[] };
  return data.entitlements || [];
}

// --- Content Access Checker ---

export function checkMediaAccess(
  media: MediaItem,
  entitlement: UserEntitlement | null,
  tiers: PremiumTier[],
  episodeId?: string
): { locked: boolean; requiredTier?: PremiumTier; reason?: string } {
  const activeTier =
    entitlement && entitlement.status === 'active'
      ? tiers.find((t) => t.id === entitlement.tierId)
      : null;

  for (const tier of tiers) {
    if (tier.accessScope === 'custom') {
      const isIncluded =
        (tier.includedMediaIds && tier.includedMediaIds.includes(media.id)) ||
        (episodeId && tier.includedEpisodeIds && tier.includedEpisodeIds.includes(episodeId));
      const isExcluded = tier.excludedMediaIds && tier.excludedMediaIds.includes(media.id);

      if (isIncluded && !isExcluded) {
        if (!activeTier || (activeTier.id !== tier.id && activeTier.order < tier.order)) {
          return {
            locked: true,
            requiredTier: tier,
            reason: `Exclusive to ${tier.name}. Watch ${tier.adsRequired} verified ads to unlock.`,
          };
        }
      }
    }
  }

  if (activeTier && activeTier.excludedMediaIds && activeTier.excludedMediaIds.includes(media.id)) {
    return {
      locked: true,
      reason: `Excluded from your current ${activeTier.name} tier.`,
    };
  }

  return { locked: false };
}
