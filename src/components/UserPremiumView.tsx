import React, { useState, useEffect, useCallback } from 'react';
import {
  Sparkles,
  ShieldCheck,
  Clock,
  Users,
  Tv,
  Play,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  RefreshCw,
  Film,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type { PremiumTier } from '../types';
import {
  fetchPremiumTiers,
  fetchUserEntitlement,
  fetchPremiumSettings,
  type UserEntitlementData,
} from '../services/premiumService';
import { RewardedAdModal } from './RewardedAdModal';

interface UserPremiumViewProps {
  user: User | null;
  onSignIn: () => void;
  onBack: () => void;
  onEntitlementChanged?: () => void;
}

export const UserPremiumView: React.FC<UserPremiumViewProps> = ({
  user,
  onSignIn,
  onBack,
  onEntitlementChanged,
}) => {
  const [tiers, setTiers] = useState<PremiumTier[]>([]);
  const [entitlementData, setEntitlementData] = useState<UserEntitlementData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedTierForAd, setSelectedTierForAd] = useState<PremiumTier | null>(null);
  const [settings, setSettings] = useState<{
    adProviderEnabled: boolean;
    adProviderName: string;
    resetHourUtc: number;
  } | null>(null);

  const loadData = useCallback(async () => {
    try {
      const [fetchedTiers, fetchedEntitlement, fetchedSettings] = await Promise.all([
        fetchPremiumTiers(false),
        user ? fetchUserEntitlement() : Promise.resolve(null),
        fetchPremiumSettings(),
      ]);
      setTiers(fetchedTiers);
      setEntitlementData(fetchedEntitlement);
      if (fetchedSettings) {
        setSettings({
          adProviderEnabled: fetchedSettings.adProviderEnabled,
          adProviderName: fetchedSettings.adProviderName,
          resetHourUtc: fetchedSettings.resetHourUtc,
        });
      }
    } catch (err) {
      console.error('Failed to load premium data:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [user]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleRefresh = () => {
    setRefreshing(true);
    void loadData();
  };

  const handleAdCompleted = () => {
    void loadData();
    onEntitlementChanged?.();
  };

  const formatTimeRemaining = (expiresAt: number): string => {
    const diff = expiresAt - Date.now();
    if (diff <= 0) return 'Expired';
    const hours = Math.floor(diff / (1000 * 60 * 60));
    const mins = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    if (hours > 24) {
      const days = Math.floor(hours / 24);
      const remHours = hours % 24;
      return `${days}d ${remHours}h remaining`;
    }
    return `${hours}h ${mins}m remaining`;
  };

  const activeEntitlement = entitlementData?.entitlement;
  const isTierActive =
    activeEntitlement?.status === 'active' &&
    (activeEntitlement.expiresAt === 0 || activeEntitlement.expiresAt > Date.now());

  return (
    <div className="space-y-8 pb-12">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="min-w-[40px] min-h-[40px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900 transition-colors"
            aria-label="Go back"
          >
            <ArrowLeft className="w-4 h-4" strokeWidth={1.75} />
          </button>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-white">Luffi Premium</h1>
            <p className="text-xs text-neutral-500">
              Watch verified ads to unlock temporary passes, extra profiles, and higher daily quotas.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={handleRefresh}
          disabled={refreshing}
          className="h-9 px-3.5 rounded-full border border-neutral-800 text-xs text-neutral-300 hover:text-white hover:bg-neutral-900 transition-colors inline-flex items-center gap-1.5"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Current Active Plan Summary (Minimal Pure-Black Grid) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="p-4 rounded-2xl bg-black border border-neutral-800 space-y-1">
          <span className="text-[11px] text-neutral-500 uppercase tracking-wider">Active Tier</span>
          <div className="flex items-center gap-2 pt-0.5">
            {isTierActive ? (
              <>
                <Sparkles className="w-4 h-4 text-white shrink-0" strokeWidth={1.75} />
                <span className="text-sm font-medium text-white truncate">
                  {activeEntitlement?.tierName}
                </span>
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full border border-neutral-700 text-white uppercase shrink-0">
                  {activeEntitlement?.tierBadge}
                </span>
              </>
            ) : (
              <>
                <ShieldCheck className="w-4 h-4 text-neutral-500 shrink-0" strokeWidth={1.75} />
                <span className="text-sm font-medium text-neutral-300">Free Tier</span>
              </>
            )}
          </div>
        </div>

        <div className="p-4 rounded-2xl bg-black border border-neutral-800 space-y-1">
          <span className="text-[11px] text-neutral-500 uppercase tracking-wider">Validity</span>
          <div className="flex items-center gap-2 pt-0.5">
            <Clock className="w-4 h-4 text-neutral-500 shrink-0" strokeWidth={1.75} />
            <span className="text-sm font-medium text-white">
              {isTierActive && activeEntitlement?.expiresAt
                ? formatTimeRemaining(activeEntitlement.expiresAt)
                : 'Standard access'}
            </span>
          </div>
        </div>

        <div className="p-4 rounded-2xl bg-black border border-neutral-800 space-y-1">
          <span className="text-[11px] text-neutral-500 uppercase tracking-wider">Daily Quota</span>
          <div className="flex items-center gap-2 pt-0.5">
            <Tv className="w-4 h-4 text-neutral-500 shrink-0" strokeWidth={1.75} />
            <span className="text-sm font-medium text-white font-mono-tabular">
              {entitlementData?.dailyUsage.limit === 0
                ? 'Unlimited'
                : `${entitlementData?.dailyUsage.remainingShows ?? 3} shows left`}
            </span>
          </div>
        </div>

        <div className="p-4 rounded-2xl bg-black border border-neutral-800 space-y-1">
          <span className="text-[11px] text-neutral-500 uppercase tracking-wider">Profiles</span>
          <div className="flex items-center gap-2 pt-0.5">
            <Users className="w-4 h-4 text-neutral-500 shrink-0" strokeWidth={1.75} />
            <span className="text-sm font-medium text-white font-mono-tabular">
              {entitlementData?.profilesCount ?? 1} / {entitlementData?.maxProfiles ?? 1} used
            </span>
          </div>
        </div>
      </div>

      {/* Provider Unavailable Alert */}
      {settings && !settings.adProviderEnabled && (
        <div className="p-4 rounded-2xl bg-neutral-950 border border-neutral-800 text-neutral-300 text-xs flex items-center gap-3">
          <AlertTriangle className="w-4 h-4 text-white shrink-0" />
          <span>
            Rewarded ad provider is currently unavailable. Tier unlocks are temporarily paused.
          </span>
        </div>
      )}

      {/* Available Passes */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-white">Available Passes</h2>
          <span className="text-xs text-neutral-500">
            {tiers.length} {tiers.length === 1 ? 'tier' : 'tiers'}
          </span>
        </div>

        {loading ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-80 rounded-2xl bg-neutral-950 border border-neutral-900 animate-pulse"
              />
            ))}
          </div>
        ) : tiers.length === 0 ? (
          <div className="p-8 rounded-2xl bg-black border border-neutral-800 text-center text-xs text-neutral-500">
            No premium passes configured yet.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {tiers.map((tier) => {
              const isCurrent = isTierActive && activeEntitlement?.tierId === tier.id;
              const isPending =
                !isCurrent &&
                activeEntitlement?.pendingTierId === tier.id &&
                (activeEntitlement.adsCompleted || 0) > 0;
              const adsWatched = isPending ? activeEntitlement.adsCompleted || 0 : 0;

              return (
                <div
                  key={tier.id}
                  className={`rounded-2xl p-5 flex flex-col justify-between bg-black border transition-colors ${
                    isCurrent ? 'border-white' : 'border-neutral-800 hover:border-neutral-700'
                  }`}
                >
                  <div className="space-y-4">
                    {/* Header */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full border border-neutral-700 text-neutral-300 uppercase tracking-wider">
                            {tier.badge}
                          </span>
                          {isCurrent && (
                            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-white text-black uppercase tracking-wider">
                              Active
                            </span>
                          )}
                        </div>
                        <h3 className="text-base font-semibold text-white pt-1">{tier.name}</h3>
                      </div>

                      <div className="text-right shrink-0">
                        <span className="text-xl font-semibold text-white font-mono-tabular">
                          {tier.adsRequired}
                        </span>
                        <span className="block text-[10px] text-neutral-500 uppercase">
                          {tier.adsRequired === 1 ? 'Ad' : 'Ads'}
                        </span>
                      </div>
                    </div>

                    <p className="text-xs text-neutral-400 leading-relaxed min-h-[36px]">
                      {tier.description}
                    </p>

                    {/* Specs */}
                    <div className="space-y-2 pt-3 border-t border-neutral-900">
                      <div className="flex items-center gap-2 text-xs text-neutral-300">
                        <Clock className="w-3.5 h-3.5 text-neutral-500 shrink-0" />
                        <span>
                          Valid for {tier.validityDuration} {tier.validityUnit}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 text-xs text-neutral-300">
                        <Users className="w-3.5 h-3.5 text-neutral-500 shrink-0" />
                        <span>Up to {tier.maxProfiles} profiles</span>
                      </div>

                      <div className="flex items-center gap-2 text-xs text-neutral-300">
                        <Tv className="w-3.5 h-3.5 text-neutral-500 shrink-0" />
                        <span>
                          {tier.dailyShowLimit === 0
                            ? 'Unlimited daily shows'
                            : `${tier.dailyShowLimit} shows/day`}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 text-xs text-neutral-300">
                        <Film className="w-3.5 h-3.5 text-neutral-500 shrink-0" />
                        <span>
                          {tier.accessScope === 'all'
                            ? 'Full catalog access'
                            : `Curated access (${tier.includedMediaIds.length} titles)`}
                        </span>
                      </div>
                    </div>

                    {/* Progress bar */}
                    {isPending && (
                      <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800 space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] text-neutral-400">
                          <span>Progress</span>
                          <span className="text-white font-mono-tabular">
                            {adsWatched} / {tier.adsRequired}
                          </span>
                        </div>
                        <div className="w-full h-1 bg-neutral-800 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-white rounded-full transition-all duration-300"
                            style={{ width: `${(adsWatched / tier.adsRequired) * 100}%` }}
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Action */}
                  <div className="pt-5 mt-5 border-t border-neutral-900">
                    {!user ? (
                      <button
                        type="button"
                        onClick={onSignIn}
                        className="w-full h-10 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 transition-colors"
                      >
                        Sign in to Unlock
                      </button>
                    ) : isCurrent ? (
                      <button
                        type="button"
                        onClick={() => setSelectedTierForAd(tier)}
                        disabled={settings ? !settings.adProviderEnabled : false}
                        className="w-full h-10 rounded-full border border-neutral-800 text-xs font-medium text-white hover:bg-neutral-900 disabled:opacity-40 transition-colors inline-flex items-center justify-center gap-1.5"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>
                          Extend (+{tier.validityDuration} {tier.validityUnit})
                        </span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSelectedTierForAd(tier)}
                        disabled={settings ? !settings.adProviderEnabled : false}
                        className="w-full h-10 rounded-full bg-white text-black text-xs font-medium hover:bg-neutral-200 disabled:bg-neutral-900 disabled:text-neutral-500 transition-colors inline-flex items-center justify-center gap-1.5"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        <span>
                          {isPending
                            ? `Watch Next Ad (${adsWatched + 1}/${tier.adsRequired})`
                            : `Watch ${tier.adsRequired} Ad${tier.adsRequired === 1 ? '' : 's'}`}
                        </span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* How It Works */}
      <div className="p-6 rounded-2xl bg-black border border-neutral-800 space-y-4">
        <h3 className="text-sm font-semibold text-white">How Luffi Passes Work</h3>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-5 text-xs">
          <div className="space-y-1">
            <div className="text-neutral-500 font-mono-tabular">01</div>
            <div className="font-medium text-white">Select a Pass</div>
            <p className="text-neutral-400 leading-relaxed">
              Pick a pass matching your desired duration, daily watch limit, and profile count.
            </p>
          </div>
          <div className="space-y-1">
            <div className="text-neutral-500 font-mono-tabular">02</div>
            <div className="font-medium text-white">Complete Verified Ads</div>
            <p className="text-neutral-400 leading-relaxed">
              Each ad session is verified server-side via HMAC signatures upon completion.
            </p>
          </div>
          <div className="space-y-1">
            <div className="text-neutral-500 font-mono-tabular">03</div>
            <div className="font-medium text-white">Instant Activation</div>
            <p className="text-neutral-400 leading-relaxed">
              Entitlements activate automatically once all required ads are verified.
            </p>
          </div>
        </div>
      </div>

      {selectedTierForAd && (
        <RewardedAdModal
          isOpen={Boolean(selectedTierForAd)}
          tier={selectedTierForAd}
          onClose={() => setSelectedTierForAd(null)}
          onAdCompleted={handleAdCompleted}
        />
      )}
    </div>
  );
};
