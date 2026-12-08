import React, { useState, useEffect } from 'react';
import {
  Crown,
  Sparkles,
  Film,
  Star,
  Zap,
  Plus,
  Trash2,
  Copy,
  Edit3,
  ChevronUp,
  ChevronDown,
  Save,
  Search,
  CheckSquare,
  Square,
  Ban,
  Clock,
  Users,
  Tv,
  Settings,
  UserCheck,
  RefreshCw,
  AlertCircle,
  Shield,
  Layers,
  Sliders,
  Check,
} from 'lucide-react';
import { fetchEpisodes } from '../services/firestoreService';
import { extractReadableError } from '../lib/validators';
import { CustomSelect } from './CustomSelect';
import type {
  EpisodeItem,
  MediaItem,
  PremiumTier,
  PremiumGlobalSettings,
  UserEntitlement,
} from '../types';
import {
  fetchPremiumTiers,
  fetchPremiumSettings,
  adminSaveTier,
  adminDeleteTier,
  adminUpdateSettings,
  adminGrantEntitlement,
  adminRevokeEntitlement,
  adminFetchStats,
  adminFetchUsers,
} from '../services/premiumService';

interface AdminStats {
  totalTiers: number;
  activeTiers: number;
  totalAdsWatched: number;
  activeEntitlementsCount: number;
  totalUsersWithProfiles: number;
}

interface AdminPremiumManagerProps {
  catalog: MediaItem[];
}

type AdminSubTab = 'tiers' | 'content' | 'settings' | 'users';

const COLOR_PRESETS = ['#FFFFFF', '#D4D4D4', '#A3A3A3', '#737373', '#525252'];
const ICON_OPTIONS = ['Crown', 'Sparkles', 'Film', 'Star', 'Zap'];

export const AdminPremiumManager: React.FC<AdminPremiumManagerProps> = ({ catalog }) => {
  const [activeTab, setActiveTab] = useState<AdminSubTab>('tiers');
  const [tiers, setTiers] = useState<PremiumTier[]>([]);
  const [settings, setSettings] = useState<PremiumGlobalSettings | null>(null);
  const [, setLoading] = useState(true);
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [usersList, setUsersList] = useState<UserEntitlement[]>([]);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [expandedMediaId, setExpandedMediaId] = useState<string | null>(null);
  const [episodesByMedia, setEpisodesByMedia] = useState<Record<string, EpisodeItem[]>>({});
  const [loadingEpisodesFor, setLoadingEpisodesFor] = useState<string | null>(null);

  // Tier Editing / Creation Modal
  const [editingTier, setEditingTier] = useState<Partial<PremiumTier> | null>(null);
  const [isNewTier, setIsNewTier] = useState(false);

  // Content Access Manager state
  const [selectedTierIdForContent, setSelectedTierIdForContent] = useState<string>('');
  const [contentSearch, setContentSearch] = useState('');
  const [contentCategoryFilter, setContentCategoryFilter] = useState<string>('all');
  const [includedIds, setIncludedIds] = useState<string[]>([]);
  const [excludedIds, setExcludedIds] = useState<string[]>([]);
  const [includedEpIds, setIncludedEpIds] = useState<string[]>([]);
  const [contentLimits, setContentLimits] = useState({
    maxMovies: 0,
    maxSeries: 0,
    maxEpisodes: 0,
  });

  // Manual User Grant state
  const [grantUserId, setGrantUserId] = useState('');
  const [grantTierId, setGrantTierId] = useState('');
  const [grantDurationHours, setGrantDurationHours] = useState<number>(24);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [fetchedTiers, fetchedSettings, fetchedStats, fetchedUsers] = await Promise.all([
        fetchPremiumTiers(true),
        fetchPremiumSettings(),
        adminFetchStats().catch(() => null),
        adminFetchUsers().catch(() => []),
      ]);
      setTiers(fetchedTiers);
      setSettings(fetchedSettings);
      setStats(fetchedStats);
      setUsersList(fetchedUsers);

      if (fetchedTiers.length > 0 && !selectedTierIdForContent) {
        setSelectedTierIdForContent(fetchedTiers[0].id);
        setIncludedIds(fetchedTiers[0].includedMediaIds || []);
        setExcludedIds(fetchedTiers[0].excludedMediaIds || []);
        setIncludedEpIds(fetchedTiers[0].includedEpisodeIds || []);
        setContentLimits({
          maxMovies: fetchedTiers[0].maxMovies || 0,
          maxSeries: fetchedTiers[0].maxSeries || 0,
          maxEpisodes: fetchedTiers[0].maxEpisodes || 0,
        });
      }
    } catch (err) {
      console.error('Failed to load admin premium data:', err);
      showFeedback('error', 'Failed to load premium data.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const showFeedback = (type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    setTimeout(() => setFeedback(null), 4000);
  };

  // Sync Content Access tab when selected tier changes
  const handleSelectTierForContent = (tierId: string) => {
    setSelectedTierIdForContent(tierId);
    const found = tiers.find((t) => t.id === tierId);
    if (found) {
      setIncludedIds(found.includedMediaIds || []);
      setExcludedIds(found.excludedMediaIds || []);
      setIncludedEpIds(found.includedEpisodeIds || []);
      setContentLimits({
        maxMovies: found.maxMovies || 0,
        maxSeries: found.maxSeries || 0,
        maxEpisodes: found.maxEpisodes || 0,
      });
    }
  };

  // --- Tier Operations ---

  const handleStartCreateTier = () => {
    setIsNewTier(true);
    setEditingTier({
      name: '',
      description: '',
      badge: 'PASS',
      color: '#FFFFFF',
      icon: 'Crown',
      adsRequired: 3,
      validityDuration: 1,
      validityUnit: 'days',
      maxProfiles: 3,
      dailyShowLimit: 10,
      order: tiers.length + 1,
      enabled: true,
      accessScope: 'all',
      includedMediaIds: [],
      excludedMediaIds: [],
      includedEpisodeIds: [],
    });
  };

  const handleDuplicateTier = (tier: PremiumTier) => {
    setIsNewTier(true);
    setEditingTier({
      ...tier,
      id: undefined,
      name: `${tier.name} (Copy)`,
      order: tiers.length + 1,
    });
  };

  const handleSaveEditingTier = async () => {
    if (!editingTier || !editingTier.name?.trim()) {
      showFeedback('error', 'Tier name is required.');
      return;
    }

    try {
      const saved = await adminSaveTier(editingTier as PremiumTier);
      showFeedback('success', `Tier "${saved.name}" saved successfully.`);
      setEditingTier(null);
      void loadAll();
    } catch (err) {
      showFeedback('error', extractReadableError(err, 'Failed to save tier.'));
    }
  };

  const handleDeleteTier = async (tierId: string, name: string) => {
    if (!window.confirm(`Are you sure you want to delete the "${name}" tier?`)) return;
    try {
      await adminDeleteTier(tierId);
      showFeedback('success', `Tier "${name}" deleted.`);
      void loadAll();
    } catch (err) {
      showFeedback('error', extractReadableError(err, 'Failed to delete tier.'));
    }
  };

  const handleToggleTierEnabled = async (tier: PremiumTier) => {
    try {
      await adminSaveTier({ ...tier, enabled: !tier.enabled });
      setTiers((prev) =>
        prev.map((t) => (t.id === tier.id ? { ...t, enabled: !t.enabled } : t))
      );
      showFeedback('success', `Tier "${tier.name}" ${tier.enabled ? 'disabled' : 'enabled'}.`);
    } catch (err) {
      showFeedback('error', extractReadableError(err, 'Failed to toggle tier status.'));
    }
  };

  const handleMoveTier = async (index: number, direction: 'up' | 'down') => {
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= tiers.length) return;

    const newTiers = [...tiers];
    const temp = newTiers[index];
    newTiers[index] = newTiers[targetIndex];
    newTiers[targetIndex] = temp;

    newTiers.forEach((t, i) => {
      t.order = i + 1;
    });

    setTiers(newTiers);

    try {
      await Promise.all([
        adminSaveTier(newTiers[index]),
        adminSaveTier(newTiers[targetIndex]),
      ]);
    } catch (err) {
      showFeedback('error', extractReadableError(err, 'Failed to save order.'));
    }
  };

  // --- Content Access Manager Operations ---

  const currentContentTier = tiers.find((t) => t.id === selectedTierIdForContent);

  const filteredCatalog = catalog.filter((item) => {
    const matchesSearch =
      !contentSearch ||
      item.title.toLowerCase().includes(contentSearch.toLowerCase()) ||
      (item.authorOrCreator && item.authorOrCreator.toLowerCase().includes(contentSearch.toLowerCase()));
    const matchesCategory =
      contentCategoryFilter === 'all' || item.category === contentCategoryFilter;
    return matchesSearch && matchesCategory;
  });

  const handleToggleInclude = (mediaId: string) => {
    setIncludedIds((prev) => {
      const isAlready = prev.includes(mediaId);
      if (isAlready) return prev.filter((id) => id !== mediaId);
      // Remove from excluded if included
      setExcludedIds((ex) => ex.filter((id) => id !== mediaId));
      return [...prev, mediaId];
    });
  };

  const handleToggleExclude = (mediaId: string) => {
    setExcludedIds((prev) => {
      const isAlready = prev.includes(mediaId);
      if (isAlready) return prev.filter((id) => id !== mediaId);
      // Remove from included if excluded
      setIncludedIds((inc) => inc.filter((id) => id !== mediaId));
      return [...prev, mediaId];
    });
  };

  const handleSelectAllVisible = () => {
    const visibleIds = filteredCatalog.map((m) => m.id);
    setIncludedIds((prev) => Array.from(new Set([...prev, ...visibleIds])));
    setExcludedIds((prev) => prev.filter((id) => !visibleIds.includes(id)));
  };

  const handleRemoveAllVisible = () => {
    const visibleIds = new Set(filteredCatalog.map((m) => m.id));
    setIncludedIds((prev) => prev.filter((id) => !visibleIds.has(id)));
    setExcludedIds((prev) => prev.filter((id) => !visibleIds.has(id)));
  };

  const handleToggleExpandEpisodes = async (mediaId: string) => {
    if (expandedMediaId === mediaId) {
      setExpandedMediaId(null);
      return;
    }
    setExpandedMediaId(mediaId);
    if (!episodesByMedia[mediaId]) {
      setLoadingEpisodesFor(mediaId);
      try {
        const list = await fetchEpisodes(mediaId);
        setEpisodesByMedia((prev) => ({ ...prev, [mediaId]: list }));
      } catch {
        setEpisodesByMedia((prev) => ({ ...prev, [mediaId]: [] }));
      } finally {
        setLoadingEpisodesFor(null);
      }
    }
  };

  const handleToggleIncludeEpisode = (episodeId: string) => {
    setIncludedEpIds((prev) =>
      prev.includes(episodeId) ? prev.filter((id) => id !== episodeId) : [...prev, episodeId]
    );
  };

  const handleToggleSeasonEpisodes = (seasonEpisodes: EpisodeItem[]) => {
    const ids = seasonEpisodes.map((ep) => ep.id);
    const allSelected = ids.every((id) => includedEpIds.includes(id));
    if (allSelected) {
      setIncludedEpIds((prev) => prev.filter((id) => !ids.includes(id)));
    } else {
      setIncludedEpIds((prev) => Array.from(new Set([...prev, ...ids])));
    }
  };

  const handleSaveContentAccess = async () => {
    if (!currentContentTier) return;
    try {
      await adminSaveTier({
        ...currentContentTier,
        accessScope: includedIds.length > 0 || includedEpIds.length > 0 ? 'custom' : 'all',
        includedMediaIds: includedIds,
        excludedMediaIds: excludedIds,
        includedEpisodeIds: includedEpIds,
        maxMovies: contentLimits.maxMovies > 0 ? contentLimits.maxMovies : null,
        maxSeries: contentLimits.maxSeries > 0 ? contentLimits.maxSeries : null,
        maxEpisodes: contentLimits.maxEpisodes > 0 ? contentLimits.maxEpisodes : null,
      });
      showFeedback('success', `Content access for "${currentContentTier.name}" saved!`);
      void loadAll();
    } catch (err) {
      showFeedback('error', extractReadableError(err, 'Failed to save content access.'));
    }
  };

  // --- Global Settings Operations ---

  const handleSaveSettings = async () => {
    if (!settings) return;
    try {
      const updated = await adminUpdateSettings(settings);
      setSettings(updated);
      showFeedback('success', 'Global premium settings updated.');
    } catch (err) {
      showFeedback('error', extractReadableError(err, 'Failed to update settings.'));
    }
  };

  // --- Manual Grant Operations ---

  const handleManualGrant = async () => {
    if (!grantUserId.trim() || !grantTierId) {
      showFeedback('error', 'Please enter a User ID and select a tier.');
      return;
    }
    try {
      await adminGrantEntitlement(grantUserId.trim(), grantTierId, grantDurationHours);
      showFeedback('success', `Granted pass to user ${grantUserId}!`);
      setGrantUserId('');
      void loadAll();
    } catch (err) {
      showFeedback('error', extractReadableError(err, 'Grant failed.'));
    }
  };

  const handleManualRevoke = async (uid: string) => {
    if (!window.confirm(`Revoke premium entitlement for user ${uid}?`)) return;
    try {
      await adminRevokeEntitlement(uid);
      showFeedback('success', `Revoked pass for user ${uid}.`);
      void loadAll();
    } catch (err) {
      showFeedback('error', extractReadableError(err, 'Failed to revoke.'));
    }
  };

  return (
    <div className="space-y-8">
      {/* Feedback banner */}
      {feedback && (
        <div
          className={`p-4 rounded-2xl flex items-center gap-3 text-xs font-medium animate-in fade-in duration-200 ${
            feedback.type === 'success'
              ? 'bg-emerald-500/10 border border-emerald-500/30 text-emerald-300'
              : 'bg-red-500/10 border border-red-500/30 text-red-300'
          }`}
        >
          {feedback.type === 'success' ? (
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}

      {/* Sub Tabs Navigation */}
      <div className="flex items-center gap-2 overflow-x-auto no-scrollbar border-b border-neutral-800 pb-4">
        <button
          type="button"
          onClick={() => setActiveTab('tiers')}
          className={`px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap shrink-0 transition-colors inline-flex items-center gap-1.5 ${
            activeTab === 'tiers'
              ? 'bg-white text-black'
              : 'text-neutral-400 hover:text-white bg-neutral-900'
          }`}
        >
          <Crown className="w-3.5 h-3.5" />
          <span>Tiers</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('content')}
          className={`px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap shrink-0 transition-colors inline-flex items-center gap-1.5 ${
            activeTab === 'content'
              ? 'bg-white text-black'
              : 'text-neutral-400 hover:text-white bg-neutral-900'
          }`}
        >
          <Layers className="w-3.5 h-3.5" />
          <span>Access</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('settings')}
          className={`px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap shrink-0 transition-colors inline-flex items-center gap-1.5 ${
            activeTab === 'settings'
              ? 'bg-white text-black'
              : 'text-neutral-400 hover:text-white bg-neutral-900'
          }`}
        >
          <Sliders className="w-3.5 h-3.5" />
          <span>Settings</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('users')}
          className={`px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap shrink-0 transition-colors inline-flex items-center gap-1.5 ${
            activeTab === 'users'
              ? 'bg-white text-black'
              : 'text-neutral-400 hover:text-white bg-neutral-900'
          }`}
        >
          <UserCheck className="w-3.5 h-3.5" />
          <span>Users</span>
        </button>
      </div>

      {/* TAB 1: TIERS & PASSES */}
      {activeTab === 'tiers' && (
        <div className="space-y-6">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-xl font-bold text-white tracking-tight">Premium Tiers</h2>
              <p className="text-xs text-neutral-400">
                Configure advertisement counts, duration, profile limits, and quotas.
              </p>
            </div>
            <button
              type="button"
              onClick={handleStartCreateTier}
              className="px-4 py-2 text-xs font-bold text-black bg-white hover:bg-neutral-200 rounded-xl transition-colors inline-flex items-center gap-1.5 shadow-md"
            >
              <Plus className="w-4 h-4" />
              <span>New Tier</span>
            </button>
          </div>

          <div className="space-y-3">
            {tiers.map((tier, idx) => (
              <div
                key={tier.id}
                className="p-5 rounded-2xl bg-neutral-950 border border-neutral-800 flex flex-col md:flex-row md:items-center justify-between gap-4 transition-colors hover:border-neutral-700"
              >
                <div className="flex items-center gap-4">
                  <div className="flex flex-col gap-1 text-neutral-500">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => handleMoveTier(idx, 'up')}
                      className="hover:text-white disabled:opacity-30"
                    >
                      <ChevronUp className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === tiers.length - 1}
                      onClick={() => handleMoveTier(idx, 'down')}
                      className="hover:text-white disabled:opacity-30"
                    >
                      <ChevronDown className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full border border-neutral-700 text-neutral-300 tracking-wider uppercase">
                        {tier.badge}
                      </span>
                      <h3 className="text-base font-bold text-white">{tier.name}</h3>
                      <span
                        className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                          tier.enabled
                            ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                            : 'bg-neutral-800 text-neutral-400'
                        }`}
                      >
                        {tier.enabled ? 'Active' : 'Disabled'}
                      </span>
                    </div>

                    <p className="text-xs text-neutral-400 max-w-xl line-clamp-1">
                      {tier.description}
                    </p>

                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-neutral-400 pt-1">
                      <span><strong>{tier.adsRequired}</strong> ads</span>
                      <span>•</span>
                      <span><strong>{tier.validityDuration} {tier.validityUnit}</strong></span>
                      <span>•</span>
                      <span><strong>{tier.maxProfiles}</strong> profiles</span>
                      <span>•</span>
                      <span>
                        {tier.dailyShowLimit === 0 ? 'Unlimited shows' : `${tier.dailyShowLimit} shows/day`}
                      </span>
                      <span>•</span>
                      <span className="text-neutral-200">
                        {tier.accessScope === 'all'
                          ? 'All Catalog'
                          : `${tier.includedMediaIds.length} titles, ${tier.includedEpisodeIds?.length || 0} episodes assigned`}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Actions */}
                <div className="flex items-center gap-2 self-end md:self-center">
                  <button
                    type="button"
                    onClick={() => handleToggleTierEnabled(tier)}
                    className="px-3 py-1.5 text-xs text-neutral-300 hover:text-white bg-neutral-900 border border-neutral-800 rounded-lg transition-colors"
                  >
                    {tier.enabled ? 'Disable' : 'Enable'}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setIsNewTier(false);
                      setEditingTier({ ...tier });
                    }}
                    className="p-2 text-neutral-400 hover:text-white bg-neutral-900 border border-neutral-800 rounded-lg transition-colors"
                    title="Edit Tier"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => handleDuplicateTier(tier)}
                    className="p-2 text-neutral-400 hover:text-white bg-neutral-900 border border-neutral-800 rounded-lg transition-colors"
                    title="Duplicate Tier"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => handleDeleteTier(tier.id, tier.name)}
                    className="p-2 text-red-400 hover:text-red-300 bg-neutral-900 border border-neutral-800 rounded-lg transition-colors"
                    title="Delete Tier"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 2: CONTENT ACCESS MANAGER */}
      {activeTab === 'content' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-xl font-bold text-white tracking-tight">Content Access Manager</h2>
              <p className="text-xs text-neutral-400">
                Assign exactly which movies, series, or episodes are accessible or excluded per tier.
              </p>
            </div>

            <button
              type="button"
              onClick={handleSaveContentAccess}
              className="px-5 py-2 text-xs font-bold text-black bg-white hover:bg-neutral-200 rounded-xl transition-colors inline-flex items-center gap-1.5 shadow-md self-start sm:self-auto"
            >
              <Save className="w-4 h-4" />
              <span>Save Content Access</span>
            </button>
          </div>

          {/* Tier Selector Bar */}
          <div className="p-4 rounded-2xl bg-neutral-950 border border-neutral-800 flex flex-wrap items-center gap-3">
            <span className="text-xs font-semibold text-neutral-400">Managing Tier:</span>
            {tiers.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => handleSelectTierForContent(t.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all ${
                  selectedTierIdForContent === t.id
                    ? 'bg-white text-black shadow-md'
                    : 'bg-neutral-900 text-neutral-300 hover:bg-neutral-800'
                }`}
              >
                {t.name} ({t.includedMediaIds.length} titles)
              </button>
            ))}
          </div>

          {/* Quotas & Access Scope Bar */}
          <div className="p-5 rounded-2xl bg-neutral-950 border border-neutral-800 grid grid-cols-1 md:grid-cols-4 gap-4">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">
                Access Mode
              </label>
              <CustomSelect
                value={includedIds.length > 0 || includedEpIds.length > 0 ? 'custom' : 'all'}
                onChange={(val) => {
                  if (val === 'all') {
                    setIncludedIds([]);
                    setIncludedEpIds([]);
                  }
                }}
                options={[
                  {
                    value: 'all',
                    label: 'Full Catalog',
                    description: 'All titles accessible',
                  },
                  {
                    value: 'custom',
                    label: 'Custom Selection',
                    description: 'Assigned titles only',
                  },
                ]}
                variant="sm"
                ariaLabel="Access Mode"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">
                Max Movies Allowed
              </label>
              <input
                type="number"
                min={0}
                value={contentLimits.maxMovies}
                onChange={(e) =>
                  setContentLimits({ ...contentLimits, maxMovies: Number(e.target.value) || 0 })
                }
                placeholder="0 = Unlimited"
                className="w-full h-9 px-3 text-xs bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">
                Max Series Allowed
              </label>
              <input
                type="number"
                min={0}
                value={contentLimits.maxSeries}
                onChange={(e) =>
                  setContentLimits({ ...contentLimits, maxSeries: Number(e.target.value) || 0 })
                }
                placeholder="0 = Unlimited"
                className="w-full h-9 px-3 text-xs bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium text-neutral-400 uppercase tracking-wider">
                Max Episodes Allowed
              </label>
              <input
                type="number"
                min={0}
                value={contentLimits.maxEpisodes}
                onChange={(e) =>
                  setContentLimits({ ...contentLimits, maxEpisodes: Number(e.target.value) || 0 })
                }
                placeholder="0 = Unlimited"
                className="w-full h-9 px-3 text-xs bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
              />
            </div>
          </div>

          {/* Search & Bulk Action Controls */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-1">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={contentSearch}
                  onChange={(e) => setContentSearch(e.target.value)}
                  placeholder="Search titles, authors..."
                  className="w-full h-9 pl-9 pr-3 text-xs bg-neutral-950 border border-neutral-800 rounded-xl text-white focus:outline-none"
                />
              </div>

              <CustomSelect
                value={contentCategoryFilter}
                onChange={setContentCategoryFilter}
                options={[
                  { value: 'all', label: 'All Categories' },
                  { value: 'movie', label: 'Movies' },
                  { value: 'tv_show', label: 'TV Shows' },
                  { value: 'anime', label: 'Anime' },
                  { value: 'course', label: 'Courses' },
                  { value: 'music', label: 'Music' },
                ]}
                variant="sm"
                ariaLabel="Category Filter"
                className="w-36 sm:w-44 shrink-0"
              />
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleSelectAllVisible}
                className="px-3 py-2 text-xs font-medium text-neutral-300 hover:text-white bg-neutral-950 border border-neutral-800 rounded-xl transition-colors inline-flex items-center gap-1.5"
              >
                <CheckSquare className="w-3.5 h-3.5" />
                <span>Select All ({filteredCatalog.length})</span>
              </button>

              <button
                type="button"
                onClick={handleRemoveAllVisible}
                className="px-3 py-2 text-xs font-medium text-neutral-300 hover:text-white bg-neutral-950 border border-neutral-800 rounded-xl transition-colors inline-flex items-center gap-1.5"
              >
                <Square className="w-3.5 h-3.5" />
                <span>Remove All</span>
              </button>
            </div>
          </div>

          {/* Content Catalog Table / List */}
          <div className="rounded-2xl border border-neutral-800 bg-neutral-950 overflow-hidden divide-y divide-neutral-900">
            {filteredCatalog.length === 0 ? (
              <div className="p-8 text-center text-xs text-neutral-500">
                No catalog items found matching search.
              </div>
            ) : (
              filteredCatalog.map((item) => {
                const isIncluded = includedIds.includes(item.id);
                const isExcluded = excludedIds.includes(item.id);
                const hasEpisodes =
                  item.category === 'tv_show' ||
                  item.category === 'anime' ||
                  item.category === 'course' ||
                  item.category === 'music';
                const isExpanded = expandedMediaId === item.id;
                const itemEpisodes = episodesByMedia[item.id] || [];
                const seasonsMap = new Map<number, EpisodeItem[]>();
                for (const ep of itemEpisodes) {
                  const arr = seasonsMap.get(ep.seasonNumber) || [];
                  arr.push(ep);
                  seasonsMap.set(ep.seasonNumber, arr);
                }

                return (
                  <div key={item.id} className="hover:bg-neutral-900/40 transition-colors">
                    <div className="p-3.5 sm:p-4 flex flex-wrap items-center justify-between gap-4">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        {item.thumbnailUrl ? (
                          <img
                            src={item.thumbnailUrl}
                            alt={item.title}
                            className="w-12 h-16 sm:w-14 sm:h-20 object-cover rounded-xl border border-neutral-800 shrink-0"
                          />
                        ) : (
                          <div className="w-12 h-16 sm:w-14 sm:h-20 bg-neutral-900 rounded-xl border border-neutral-800 flex items-center justify-center shrink-0">
                            <Film className="w-5 h-5 text-neutral-600" />
                          </div>
                        )}

                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2">
                            <h4 className="text-sm font-bold text-white truncate">{item.title}</h4>
                            <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-neutral-900 text-neutral-400 uppercase tracking-wider shrink-0">
                              {item.category}
                            </span>
                          </div>
                          <p className="text-xs text-neutral-400 line-clamp-1">
                            {item.description || 'No description'}
                          </p>
                          <div className="flex items-center gap-2 text-[11px] text-neutral-500">
                            <span>{item.authorOrCreator || 'AIT'}</span>
                            {item.releaseYear && <span>• {item.releaseYear}</span>}
                          </div>
                        </div>
                      </div>

                      {/* Access Controls */}
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {hasEpisodes && (
                          <button
                            type="button"
                            onClick={() => void handleToggleExpandEpisodes(item.id)}
                            className="px-3 py-1.5 rounded-xl text-xs font-medium bg-neutral-900 text-neutral-300 hover:text-white border border-neutral-800 transition-colors"
                          >
                            {isExpanded ? 'Hide Episodes' : 'Seasons / Episodes'}
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => handleToggleInclude(item.id)}
                          className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all inline-flex items-center gap-1.5 ${
                            isIncluded
                              ? 'bg-emerald-500 text-black shadow-md'
                              : 'bg-neutral-900 text-neutral-300 hover:bg-neutral-800 border border-neutral-800'
                          }`}
                        >
                          {isIncluded && <Check className="w-3.5 h-3.5" />}
                          <span>{isIncluded ? 'Included' : 'Include'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleToggleExclude(item.id)}
                          className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all inline-flex items-center gap-1.5 ${
                            isExcluded
                              ? 'bg-red-500 text-white shadow-md'
                              : 'bg-neutral-900 text-neutral-400 hover:text-red-400 hover:bg-neutral-800 border border-neutral-800'
                          }`}
                        >
                          <Ban className="w-3.5 h-3.5" />
                          <span>{isExcluded ? 'Excluded' : 'Exclude'}</span>
                        </button>
                      </div>
                    </div>

                    {/* Expandable Season / Episode Selector */}
                    {isExpanded && (
                      <div className="px-4 pb-4 pt-1 border-t border-neutral-900/80 bg-black/60 space-y-3">
                        {loadingEpisodesFor === item.id ? (
                          <p className="text-xs text-neutral-500 py-2">Loading episodes...</p>
                        ) : itemEpisodes.length === 0 ? (
                          <p className="text-xs text-neutral-500 py-2">No individual episodes added for this title yet.</p>
                        ) : (
                          Array.from(seasonsMap.entries())
                            .sort((a, b) => a[0] - b[0])
                            .map(([seasonNum, eps]) => {
                              const seasonSelected = eps.every((e) => includedEpIds.includes(e.id));
                              return (
                                <div key={seasonNum} className="space-y-1.5">
                                  <div className="flex items-center justify-between">
                                    <span className="text-xs font-semibold text-neutral-300">
                                      Season {seasonNum} ({eps.length})
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => handleToggleSeasonEpisodes(eps)}
                                      className="text-[11px] text-neutral-400 hover:text-white underline"
                                    >
                                      {seasonSelected ? 'Unselect Season' : 'Select Season'}
                                    </button>
                                  </div>
                                  <div className="flex flex-wrap gap-1.5">
                                    {eps.map((ep) => {
                                      const epSelected = includedEpIds.includes(ep.id);
                                      return (
                                        <button
                                          key={ep.id}
                                          type="button"
                                          onClick={() => handleToggleIncludeEpisode(ep.id)}
                                          className={`px-2.5 py-1 rounded-lg text-[11px] border transition-colors ${
                                            epSelected
                                              ? 'bg-white text-black border-white font-medium'
                                              : 'bg-neutral-950 text-neutral-400 border-neutral-800 hover:text-white'
                                          }`}
                                        >
                                          E{ep.episodeNumber}: {ep.title}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              );
                            })
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* TAB 3: GLOBAL SETTINGS */}
      {activeTab === 'settings' && settings && (
        <div className="space-y-6 max-w-3xl">
          <div>
            <h2 className="text-xl font-bold text-white tracking-tight">Global Premium Settings</h2>
            <p className="text-xs text-neutral-400">
              Configure daily watch reset schedules, rewarded ad provider parameters, and free tier quotas.
            </p>
          </div>

          <div className="p-6 rounded-2xl bg-neutral-950 border border-neutral-800 space-y-6">
            <div className="space-y-2">
              <label className="text-xs font-bold text-white uppercase tracking-wider">
                Daily Usage Reset Time (UTC)
              </label>
              <div className="flex items-center gap-3">
                <input
                  type="number"
                  min={0}
                  max={23}
                  value={settings.resetHourUtc}
                  onChange={(e) =>
                    setSettings({ ...settings, resetHourUtc: Number(e.target.value) || 0 })
                  }
                  className="w-24 h-10 px-3 text-sm bg-neutral-900 border border-neutral-800 rounded-xl text-white text-center focus:outline-none"
                />
                <span className="text-xs text-neutral-400">
                  :00 UTC (e.g. 0 = Midnight UTC. Daily watch counts automatically reset at this hour.)
                </span>
              </div>
            </div>

            <div className="space-y-2 pt-4 border-t border-neutral-900">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-sm font-semibold text-white">Rewarded Ad Network</h4>
                  <p className="text-xs text-neutral-400">
                    Enable or disable the rewarded ad unlocking system across the platform.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setSettings({ ...settings, adProviderEnabled: !settings.adProviderEnabled })
                  }
                  className={`w-12 h-6 rounded-full transition-colors relative ${
                    settings.adProviderEnabled ? 'bg-emerald-500' : 'bg-neutral-800'
                  }`}
                >
                  <span
                    className={`block w-4 h-4 rounded-full bg-white transition-transform ${
                      settings.adProviderEnabled ? 'translate-x-7' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>

            <div className="space-y-2 pt-4 border-t border-neutral-900">
              <label className="text-xs font-bold text-white uppercase tracking-wider">
                Ad Provider Display Name
              </label>
              <input
                type="text"
                value={settings.adProviderName}
                onChange={(e) => setSettings({ ...settings, adProviderName: e.target.value })}
                className="w-full h-10 px-3 text-sm bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
              />
            </div>

            <div className="space-y-2 pt-4 border-t border-neutral-900">
              <label className="text-xs font-bold text-white uppercase tracking-wider">
                Ad Duration (Seconds)
              </label>
              <div className="flex items-center gap-3">
                <input
                  type="number"
                  min={5}
                  max={60}
                  value={settings.adDurationSeconds}
                  onChange={(e) =>
                    setSettings({ ...settings, adDurationSeconds: Number(e.target.value) || 15 })
                  }
                  className="w-24 h-10 px-3 text-sm bg-neutral-900 border border-neutral-800 rounded-xl text-white text-center focus:outline-none"
                />
                <span className="text-xs text-neutral-400">
                  Minimum seconds the user must watch before HMAC cryptographic verification passes.
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-4 border-t border-neutral-900">
              <div className="space-y-2">
                <label className="text-xs font-bold text-white uppercase tracking-wider">
                  Free Tier Daily Shows Limit
                </label>
                <input
                  type="number"
                  min={0}
                  value={settings.freeTierDailyShowLimit}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      freeTierDailyShowLimit: Number(e.target.value) || 0,
                    })
                  }
                  className="w-full h-10 px-3 text-sm bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
                />
                <p className="text-[11px] text-neutral-500">
                  Max shows a non-premium user can view per day before receiving a limit prompt.
                </p>
              </div>

              <div className="space-y-2">
                <label className="text-xs font-bold text-white uppercase tracking-wider">
                  Free Tier Max Profiles
                </label>
                <input
                  type="number"
                  min={1}
                  value={settings.freeTierMaxProfiles}
                  onChange={(e) =>
                    setSettings({ ...settings, freeTierMaxProfiles: Number(e.target.value) || 1 })
                  }
                  className="w-full h-10 px-3 text-sm bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
                />
                <p className="text-[11px] text-neutral-500">
                  Maximum sub-profiles allowed for free members.
                </p>
              </div>
            </div>

            <div className="pt-4 border-t border-neutral-900">
              <button
                type="button"
                onClick={handleSaveSettings}
                className="px-6 py-2.5 text-xs font-bold text-black bg-white hover:bg-neutral-200 rounded-xl transition-colors shadow-md inline-flex items-center gap-2"
              >
                <Save className="w-4 h-4" />
                <span>Save Global Settings</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: USERS & ANALYTICS */}
      {activeTab === 'users' && (
        <div className="space-y-8">
          {/* Stats overview */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="p-5 rounded-2xl bg-neutral-950 border border-neutral-800 space-y-1">
              <span className="text-[11px] text-neutral-500 uppercase tracking-wider font-semibold">
                Total Ads Verified
              </span>
              <p className="text-2xl font-black text-white">
                {stats?.totalAdsWatched ?? 0}
              </p>
            </div>

            <div className="p-5 rounded-2xl bg-neutral-950 border border-neutral-800 space-y-1">
              <span className="text-[11px] text-neutral-500 uppercase tracking-wider font-semibold">
                Active Entitlements
              </span>
              <p className="text-2xl font-black text-emerald-400">
                {stats?.activeEntitlementsCount ?? usersList.length}
              </p>
            </div>

            <div className="p-5 rounded-2xl bg-neutral-950 border border-neutral-800 space-y-1">
              <span className="text-[11px] text-neutral-500 uppercase tracking-wider font-semibold">
                Active Tiers
              </span>
              <p className="text-2xl font-black text-white">
                {stats?.activeTiers ?? tiers.filter((t) => t.enabled).length}
              </p>
            </div>

            <div className="p-5 rounded-2xl bg-neutral-950 border border-neutral-800 space-y-1">
              <span className="text-[11px] text-neutral-500 uppercase tracking-wider font-semibold">
                Profiles Created
              </span>
              <p className="text-2xl font-black text-blue-400">
                {stats?.totalUsersWithProfiles ?? 0}
              </p>
            </div>
          </div>

          {/* Manual Grant Box */}
          <div className="p-6 rounded-2xl bg-neutral-950 border border-neutral-800 space-y-4">
            <div className="space-y-1">
              <h3 className="text-base font-bold text-white">Manual Premium Grant & Override</h3>
              <p className="text-xs text-neutral-400">
                Directly grant, extend, or revoke premium tiers for customer support or VIP gifts.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <input
                type="text"
                placeholder="User UID (e.g. abc123xyz)"
                value={grantUserId}
                onChange={(e) => setGrantUserId(e.target.value)}
                className="h-10 px-3 text-xs bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
              />

              <CustomSelect
                value={grantTierId}
                onChange={setGrantTierId}
                placeholder="Select Tier to Grant..."
                options={tiers.map((t) => ({
                  value: t.id,
                  label: t.name,
                  description: `${t.validityDuration} ${t.validityUnit} · ${t.maxProfiles} profiles`,
                }))}
                variant="md-box"
                ariaLabel="Select Tier to Grant"
              />

              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  value={grantDurationHours}
                  onChange={(e) => setGrantDurationHours(Number(e.target.value) || 24)}
                  placeholder="Hours"
                  className="w-24 h-10 px-3 text-xs bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleManualGrant}
                  className="flex-1 h-10 text-xs font-bold text-black bg-white hover:bg-neutral-200 rounded-xl transition-colors"
                >
                  Grant Pass
                </button>
              </div>
            </div>
          </div>

          {/* Users Table */}
          <div className="space-y-3">
            <h3 className="text-base font-bold text-white">Active Premium Entitlements</h3>
            <div className="rounded-2xl border border-neutral-800 bg-neutral-950 overflow-hidden divide-y divide-neutral-900">
              {usersList.length === 0 ? (
                <div className="p-8 text-center text-xs text-neutral-500">
                  No active entitlements on record. Users will appear here as they unlock tiers through ads or manual grants.
                </div>
              ) : (
                usersList.map((u) => {
                  const isExpired = u.status !== 'active' || (u.expiresAt > 0 && u.expiresAt < Date.now());

                  return (
                    <div
                      key={u.userId}
                      className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-neutral-300 font-semibold">{u.userId}</span>
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full border border-neutral-700 text-neutral-300 uppercase">
                            {u.tierBadge || u.tierName}
                          </span>
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                              isExpired
                                ? 'bg-neutral-800 text-neutral-400'
                                : 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                            }`}
                          >
                            {isExpired ? 'Expired' : 'Active'}
                          </span>
                        </div>
                        <div className="flex items-center gap-3 text-neutral-500 text-[11px]">
                          <span>Method: <strong>{u.grantedBy}</strong></span>
                          <span>•</span>
                          <span>
                            Expires:{' '}
                            {u.expiresAt > 0
                              ? new Date(u.expiresAt).toLocaleString()
                              : 'Never (Lifetime)'}
                          </span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => handleManualRevoke(u.userId)}
                        className="px-3 py-1.5 text-xs text-red-400 hover:text-red-300 bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 rounded-lg transition-colors self-start sm:self-auto"
                      >
                        Revoke
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* EDIT / CREATE TIER MODAL */}
      {editingTier && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="relative w-full max-w-2xl bg-neutral-950 border border-neutral-800 rounded-3xl p-6 sm:p-8 space-y-6 max-h-[90vh] overflow-y-auto shadow-2xl">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-4">
              <h3 className="text-lg font-bold text-white">
                {isNewTier ? 'Create New Premium Tier' : `Edit Tier: ${editingTier.name}`}
              </h3>
              <button
                type="button"
                onClick={() => setEditingTier(null)}
                className="text-xs text-neutral-400 hover:text-white"
              >
                Cancel
              </button>
            </div>

            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-neutral-400 uppercase font-semibold">Tier Name</label>
                  <input
                    type="text"
                    value={editingTier.name || ''}
                    onChange={(e) => setEditingTier({ ...editingTier, name: e.target.value })}
                    placeholder="e.g. AIT Gold Pass"
                    className="w-full h-10 px-3 bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-neutral-400 uppercase font-semibold">Badge Label</label>
                  <input
                    type="text"
                    value={editingTier.badge || ''}
                    onChange={(e) => setEditingTier({ ...editingTier, badge: e.target.value })}
                    placeholder="e.g. GOLD"
                    className="w-full h-10 px-3 bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-neutral-400 uppercase font-semibold">Description</label>
                <textarea
                  rows={2}
                  value={editingTier.description || ''}
                  onChange={(e) => setEditingTier({ ...editingTier, description: e.target.value })}
                  placeholder="Describe perks and requirements..."
                  className="w-full p-3 bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none resize-none"
                />
              </div>

              {/* Color & Icon */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-neutral-400 uppercase font-semibold">Accent Color</label>
                  <div className="flex items-center gap-2">
                    {COLOR_PRESETS.map((color) => (
                      <button
                        key={color}
                        type="button"
                        onClick={() => setEditingTier({ ...editingTier, color })}
                        className={`w-7 h-7 rounded-full border-2 transition-transform ${
                          editingTier.color === color ? 'border-white scale-110' : 'border-transparent'
                        }`}
                        style={{ backgroundColor: color }}
                      />
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="text-neutral-400 uppercase font-semibold">Icon</label>
                  <CustomSelect
                    value={editingTier.icon || 'Crown'}
                    onChange={(val) => setEditingTier({ ...editingTier, icon: val })}
                    options={ICON_OPTIONS.map((ico) => ({
                      value: ico,
                      label: ico,
                      icon:
                        ico === 'Crown' ? (
                          <Crown className="w-3.5 h-3.5" />
                        ) : ico === 'Sparkles' ? (
                          <Sparkles className="w-3.5 h-3.5" />
                        ) : ico === 'Film' ? (
                          <Film className="w-3.5 h-3.5" />
                        ) : ico === 'Star' ? (
                          <Star className="w-3.5 h-3.5" />
                        ) : (
                          <Zap className="w-3.5 h-3.5" />
                        ),
                    }))}
                    variant="md-box"
                    ariaLabel="Tier Icon"
                  />
                </div>
              </div>

              {/* Ads & Validity */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-3 border-t border-neutral-900">
                <div className="space-y-1.5">
                  <label className="text-neutral-400 uppercase font-semibold">Ads Required</label>
                  <input
                    type="number"
                    min={0}
                    max={50}
                    value={editingTier.adsRequired ?? 3}
                    onChange={(e) =>
                      setEditingTier({ ...editingTier, adsRequired: Number(e.target.value) || 0 })
                    }
                    className="w-full h-10 px-3 bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-neutral-400 uppercase font-semibold">Validity Duration</label>
                  <input
                    type="number"
                    min={1}
                    value={editingTier.validityDuration ?? 1}
                    onChange={(e) =>
                      setEditingTier({ ...editingTier, validityDuration: Number(e.target.value) || 1 })
                    }
                    className="w-full h-10 px-3 bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-neutral-400 uppercase font-semibold">Duration Unit</label>
                  <CustomSelect
                    value={editingTier.validityUnit || 'days'}
                    onChange={(val) =>
                      setEditingTier({
                        ...editingTier,
                        validityUnit: val as 'hours' | 'days',
                      })
                    }
                    options={[
                      { value: 'hours', label: 'Hours' },
                      { value: 'days', label: 'Days' },
                    ]}
                    variant="md-box"
                    ariaLabel="Duration Unit"
                  />
                </div>
              </div>

              {/* Profiles & Daily Limit */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-neutral-900">
                <div className="space-y-1.5">
                  <label className="text-neutral-400 uppercase font-semibold">Max Profiles Allowed</label>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={editingTier.maxProfiles ?? 3}
                    onChange={(e) =>
                      setEditingTier({ ...editingTier, maxProfiles: Number(e.target.value) || 1 })
                    }
                    className="w-full h-10 px-3 bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-neutral-400 uppercase font-semibold">Daily Shows Limit</label>
                  <input
                    type="number"
                    min={0}
                    value={editingTier.dailyShowLimit ?? 10}
                    onChange={(e) =>
                      setEditingTier({ ...editingTier, dailyShowLimit: Number(e.target.value) || 0 })
                    }
                    placeholder="0 = Unlimited"
                    className="w-full h-10 px-3 bg-neutral-900 border border-neutral-800 rounded-xl text-white focus:outline-none"
                  />
                  <p className="text-[10px] text-neutral-500">Set to 0 for unlimited daily shows.</p>
                </div>
              </div>

              {/* Enabled toggle */}
              <div className="pt-3 border-t border-neutral-900 flex items-center justify-between">
                <div>
                  <h4 className="text-sm font-semibold text-white">Tier Active</h4>
                  <p className="text-[11px] text-neutral-400">Available for users to unlock in UI</p>
                </div>
                <button
                  type="button"
                  onClick={() => setEditingTier({ ...editingTier, enabled: !editingTier.enabled })}
                  className={`w-12 h-6 rounded-full transition-colors relative ${
                    editingTier.enabled ? 'bg-emerald-500' : 'bg-neutral-800'
                  }`}
                >
                  <span
                    className={`block w-4 h-4 rounded-full bg-white transition-transform ${
                      editingTier.enabled ? 'translate-x-7' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>

            <div className="pt-4 border-t border-neutral-800 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setEditingTier(null)}
                className="px-4 py-2 text-xs font-semibold text-neutral-400 hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveEditingTier}
                className="px-6 py-2.5 text-xs font-bold text-black bg-white hover:bg-neutral-200 rounded-xl transition-all shadow-md"
              >
                Save Tier
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating Feedback Toast */}
      {feedback && (
        <div className="fixed bottom-20 md:bottom-6 right-4 z-50 max-w-sm">
          <div
            className={`p-4 rounded-2xl flex items-center gap-3 text-xs font-medium shadow-2xl backdrop-blur-md ${
              feedback.type === 'success'
                ? 'bg-neutral-950/95 border border-emerald-500/40 text-emerald-300'
                : 'bg-neutral-950/95 border border-red-500/40 text-red-300'
            }`}
          >
            {feedback.type === 'success' ? (
              <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
        </div>
      )}

      {/* Floating Feedback Toast */}
      {feedback && (
        <div className="fixed bottom-20 md:bottom-6 right-4 z-50 max-w-sm">
          <div
            className={`p-4 rounded-2xl flex items-center gap-3 text-xs font-medium shadow-2xl backdrop-blur-md ${
              feedback.type === 'success'
                ? 'bg-neutral-950/95 border border-emerald-500/40 text-emerald-300'
                : 'bg-neutral-950/95 border border-red-500/40 text-red-300'
            }`}
          >
            {feedback.type === 'success' ? (
              <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
        </div>
      )}
    </div>
  );
};
