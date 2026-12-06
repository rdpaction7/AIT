import React, { useState, useEffect } from 'react';
import {
  Sparkles,
  ShieldCheck,
  Clock,
  Users,
  Tv,
  Crown,
  Play,
  CheckCircle2,
  AlertTriangle,
  Flame,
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
  type AdVerifyResponse,
} from '../services/premiumService';
import { RewardedAdModal } from './RewardedAdModal';

interface UserPremiumViewProps {
  user: User | null;
  onSignIn: () => void;
  onBack: () => void;
}

export const UserPremiumView: React.FC<UserPremiumViewProps> = ({
  user,
  onSignIn,
  onBack,
}) => {
  const [tiers, setTiers] = useState<PremiumTier[]>([]);
  const [entitlementData, setEntitlementData] = useState<UserEntitlementData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedTierForAd, setSelectedTierForAd] = useState<PremiumTier | null>(null);
  const [settings, setSettings] = useState<{ adProviderEnabled: boolean; adProviderName: string; resetHourUtc: number } | null>(null);

  const loadData = async () => {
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
  };

  useEffect(() => {
    void loadData();
  }, [user]);

  const handleRefresh = () => {
    setRefreshing(true);
    void loadData();
  };

  const handleAdCompleted = (result: AdVerifyResponse) => {
    // Refresh user entitlement and tiers
    void loadData();
  };

  // Format countdown string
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
  const isTierActive = activeEntitlement?.status === 'active' && activeEntitlement.expiresAt > Date.now();
  const currentTier = isTierActive ? tiers.find((t) => t.id === activeEntitlement?.tierId) : null;

  return (
    <div className="space-y-10 max-w-6xl mx-auto pb-16">
      {/* Top Banner & Status */}
      <div className="relative rounded-3xl p-8 sm:p-10 border border-neutral-800 bg-gradient-to-b from-neutral-900/90 via-neutral-950 to-neutral-950 overflow-hidden shadow-2xl">
        <div className="absolute top-0 right-0 -mr-16 -mt-16 w-80 h-80 rounded-full bg-amber-500/10 blur-3xl pointer-events-none" />
        <div className="absolute bottom-0 left-0 -ml-16 -mb-16 w-80 h-80 rounded-full bg-blue-500/10 blur-3xl pointer-events-none" />

        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="space-y-3 max-w-2xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-neutral-800/80 border border-neutral-700/60 text-xs text-neutral-300">
              <Sparkles className="w-3.5 h-3.5 text-amber-400" />
              <span>Free Ad-Supported Premium Access</span>
            </div>

            <h1 className="text-3xl sm:text-4xl font-black text-white tracking-tight">
              AIT Premium Passes
            </h1>

            <p className="text-sm sm:text-base text-neutral-400 leading-relaxed">
              No credit cards, zero subscription fees. Watch short verified sponsor advertisements to unlock temporary premium access, family profiles, and increased daily streaming quotas.
            </p>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleRefresh}
              disabled={refreshing}
              className="px-4 py-2 text-xs font-medium text-neutral-300 bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 rounded-xl transition-colors inline-flex items-center gap-2"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span>Refresh Status</span>
            </button>
          </div>
        </div>

        {/* Current Active Plan Status Card */}
        <div className="mt-8 pt-8 border-t border-neutral-800/80 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="p-4 rounded-2xl bg-neutral-900/40 border border-neutral-800/60 space-y-1">
            <span className="text-[11px] font-medium text-neutral-500 uppercase tracking-wider">
              Active Tier
            </span>
            <div className="flex items-center gap-2 pt-0.5">
              {isTierActive ? (
                <>
                  <Crown className="w-4 h-4 text-amber-400" />
                  <span className="text-sm font-bold text-white">
                    {activeEntitlement?.tierName}
                  </span>
                  <span
                    className="text-[10px] font-bold px-1.5 py-0.5 rounded uppercase"
                    style={{
                      backgroundColor: `${activeEntitlement?.tierColor || '#EAB308'}20`,
                      color: activeEntitlement?.tierColor || '#EAB308',
                    }}
                  >
                    {activeEntitlement?.tierBadge}
                  </span>
                </>
              ) : (
                <>
                  <ShieldCheck className="w-4 h-4 text-neutral-400" />
                  <span className="text-sm font-bold text-neutral-300">Free Tier</span>
                </>
              )}
            </div>
          </div>

          <div className="p-4 rounded-2xl bg-neutral-900/40 border border-neutral-800/60 space-y-1">
            <span className="text-[11px] font-medium text-neutral-500 uppercase tracking-wider">
              Pass Validity
            </span>
            <div className="flex items-center gap-2 pt-0.5">
              <Clock className="w-4 h-4 text-neutral-400" />
              <span className="text-sm font-semibold text-white">
                {isTierActive && activeEntitlement?.expiresAt
                  ? formatTimeRemaining(activeEntitlement.expiresAt)
                  : 'Always Active (Free)'}
              </span>
            </div>
          </div>

          <div className="p-4 rounded-2xl bg-neutral-900/40 border border-neutral-800/60 space-y-1">
            <span className="text-[11px] font-medium text-neutral-500 uppercase tracking-wider">
              Daily Watch Quota
            </span>
            <div className="flex items-center gap-2 pt-0.5">
              <Tv className="w-4 h-4 text-neutral-400" />
              <span className="text-sm font-semibold text-white">
                {entitlementData?.dailyUsage.limit === 0
                  ? 'Unlimited'
                  : `${entitlementData?.dailyUsage.remainingShows ?? 3} shows remaining`}
              </span>
            </div>
          </div>

          <div className="p-4 rounded-2xl bg-neutral-900/40 border border-neutral-800/60 space-y-1">
            <span className="text-[11px] font-medium text-neutral-500 uppercase tracking-wider">
              Profile Allowance
            </span>
            <div className="flex items-center gap-2 pt-0.5">
              <Users className="w-4 h-4 text-neutral-400" />
              <span className="text-sm font-semibold text-white">
                {entitlementData?.profilesCount ?? 1} of {entitlementData?.maxProfiles ?? 1} profiles used
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Provider Status Alert if disabled */}
      {settings && !settings.adProviderEnabled && (
        <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-200 text-xs flex items-center gap-3">
          <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0" />
          <span>
            The Rewarded Ad Provider is currently set to offline by platform administrators. Tier unlocks are temporarily paused.
          </span>
        </div>
      )}

      {/* Available Tiers Grid */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-bold text-white tracking-tight">Available Passes</h2>
          <span className="text-xs text-neutral-400">
            {tiers.length} tier{tiers.length === 1 ? '' : 's'} configured
          </span>
        </div>

        {loading ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-96 rounded-3xl bg-neutral-900/50 border border-neutral-800 animate-pulse"
              />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {tiers.map((tier) => {
              const isCurrent = isTierActive && activeEntitlement?.tierId === tier.id;
              const isPending =
                !isCurrent &&
                activeEntitlement?.pendingTierId === tier.id &&
                (activeEntitlement.adsCompleted || 0) > 0;
              const adsWatched = isPending ? activeEntitlement.adsCompleted || 0 : 0;
              const adsLeft = Math.max(0, tier.adsRequired - adsWatched);

              return (
                <div
                  key={tier.id}
                  className={`relative rounded-3xl p-6 sm:p-8 flex flex-col justify-between transition-all duration-300 border ${
                    isCurrent
                      ? 'border-amber-500/50 bg-neutral-950 shadow-lg shadow-amber-500/5'
                      : 'border-neutral-800 bg-neutral-950/70 hover:border-neutral-700'
                  }`}
                >
                  {isCurrent && (
                    <div className="absolute -top-3 left-6 px-3 py-0.5 rounded-full bg-amber-500 text-black text-[10px] font-extrabold uppercase tracking-wider">
                      Current Active Pass
                    </div>
                  )}

                  <div className="space-y-6">
                    {/* Header: Badge & Name */}
                    <div className="flex items-start justify-between gap-4">
                      <div className="space-y-1.5">
                        <span
                          className="inline-block text-[11px] font-black px-2.5 py-0.5 rounded-lg tracking-wider uppercase"
                          style={{
                            backgroundColor: `${tier.color || '#EAB308'}20`,
                            color: tier.color || '#EAB308',
                          }}
                        >
                          {tier.badge}
                        </span>
                        <h3 className="text-xl font-bold text-white tracking-tight">
                          {tier.name}
                        </h3>
                      </div>

                      <div className="text-right">
                        <span className="text-2xl font-black text-white">
                          {tier.adsRequired}
                        </span>
                        <span className="block text-[10px] text-neutral-400 uppercase font-semibold">
                          {tier.adsRequired === 1 ? 'Ad' : 'Ads'} Required
                        </span>
                      </div>
                    </div>

                    <p className="text-xs text-neutral-400 leading-relaxed min-h-[40px]">
                      {tier.description}
                    </p>

                    {/* Features List */}
                    <div className="space-y-2.5 pt-4 border-t border-neutral-850">
                      <div className="flex items-center gap-2.5 text-xs text-neutral-300">
                        <Clock className="w-4 h-4 text-neutral-500" />
                        <span>
                          Valid for <strong>{tier.validityDuration} {tier.validityUnit}</strong>
                        </span>
                      </div>

                      <div className="flex items-center gap-2.5 text-xs text-neutral-300">
                        <Users className="w-4 h-4 text-neutral-500" />
                        <span>
                          Up to <strong>{tier.maxProfiles}</strong> sub-profiles
                        </span>
                      </div>

                      <div className="flex items-center gap-2.5 text-xs text-neutral-300">
                        <Tv className="w-4 h-4 text-neutral-500" />
                        <span>
                          {tier.dailyShowLimit === 0 ? (
                            <strong className="text-emerald-400">Unlimited daily shows</strong>
                          ) : (
                            <span>
                              <strong>{tier.dailyShowLimit}</strong> shows/day quota
                            </span>
                          )}
                        </span>
                      </div>

                      <div className="flex items-center gap-2.5 text-xs text-neutral-300">
                        <Film className="w-4 h-4 text-neutral-500" />
                        <span>
                          {tier.accessScope === 'all' ? (
                            'Full Catalog Access'
                          ) : (
                            <span>
                              Exclusive Curated Selection ({tier.includedMediaIds.length} titles)
                            </span>
                          )}
                        </span>
                      </div>
                    </div>

                    {/* Progress Bar if Partially Watched */}
                    {isPending && (
                      <div className="p-3 rounded-2xl bg-neutral-900 border border-neutral-800 space-y-2">
                        <div className="flex items-center justify-between text-[11px] text-neutral-400 font-medium">
                          <span>Unlocking Progress</span>
                          <span className="text-white font-bold">
                            {adsWatched} / {tier.adsRequired} ads
                          </span>
                        </div>
                        <div className="w-full h-1.5 bg-neutral-800 rounded-full overflow-hidden">
                          <div
                            className="h-full rounded-full transition-all duration-300"
                            style={{
                              width: `${(adsWatched / tier.adsRequired) * 100}%`,
                              backgroundColor: tier.color || '#EAB308',
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Action Button */}
                  <div className="pt-6 mt-6 border-t border-neutral-850">
                    {!user ? (
                      <button
                        type="button"
                        onClick={onSignIn}
                        className="w-full py-3 text-xs font-bold text-black bg-white hover:bg-neutral-200 rounded-2xl transition-all shadow-md"
                      >
                        Sign in to Unlock
                      </button>
                    ) : isCurrent ? (
                      <button
                        type="button"
                        onClick={() => setSelectedTierForAd(tier)}
                        className="w-full py-3 text-xs font-semibold text-neutral-300 bg-neutral-900 hover:bg-neutral-850 border border-neutral-800 rounded-2xl transition-all inline-flex items-center justify-center gap-2"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Extend Pass (+{tier.validityDuration} {tier.validityUnit})</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSelectedTierForAd(tier)}
                        disabled={settings ? !settings.adProviderEnabled : false}
                        className="w-full py-3 text-xs font-bold text-black bg-white hover:bg-neutral-200 disabled:bg-neutral-800 disabled:text-neutral-500 rounded-2xl transition-all shadow-md inline-flex items-center justify-center gap-2 group"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        <span>
                          {isPending
                            ? `Watch Next Ad (${adsWatched + 1}/${tier.adsRequired})`
                            : `Watch ${tier.adsRequired} Ad${tier.adsRequired === 1 ? '' : 's'} to Unlock`}
                        </span>
                        <ArrowRight className="w-3.5 h-3.5 transition-transform group-hover:translate-x-0.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* How It Works Explainer */}
      <div className="p-8 rounded-3xl bg-neutral-950 border border-neutral-800 space-y-6">
        <h3 className="text-lg font-bold text-white tracking-tight">How AIT Passes Work</h3>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="space-y-2">
            <div className="w-8 h-8 rounded-xl bg-neutral-900 border border-neutral-800 flex items-center justify-center text-xs font-bold text-white">
              1
            </div>
            <h4 className="text-sm font-semibold text-white">Select a Pass</h4>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Choose the tier that matches your viewing plans—from short cinema passes to multi-day family VIP access.
            </p>
          </div>

          <div className="space-y-2">
            <div className="w-8 h-8 rounded-xl bg-neutral-900 border border-neutral-800 flex items-center justify-center text-xs font-bold text-white">
              2
            </div>
            <h4 className="text-sm font-semibold text-white">Watch Verified Ads</h4>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Each 15-second sponsor video is verified with server-side HMAC signatures. No skips or fake clicks allowed.
            </p>
          </div>

          <div className="space-y-2">
            <div className="w-8 h-8 rounded-xl bg-neutral-900 border border-neutral-800 flex items-center justify-center text-xs font-bold text-white">
              3
            </div>
            <h4 className="text-sm font-semibold text-white">Automatic Activation</h4>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Once the required count is fulfilled, your account is immediately granted the tier and quotas for the full duration.
            </p>
          </div>
        </div>
      </div>

      {/* Rewarded Ad Playback Modal */}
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
