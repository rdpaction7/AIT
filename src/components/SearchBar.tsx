import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Search, Sparkles, X } from 'lucide-react';
import { categoryLabel } from '../lib/validators';
import type { MediaItem, SearchHistoryEntry } from '../types';

interface SearchBarProps {
  query: string;
  onQueryChange: (q: string) => void;
  onSubmitSearch: (q: string) => void;
  onAiSearch: (q: string) => void;
  aiSearching: boolean;
  catalog: MediaItem[];
  remoteSuggestions?: MediaItem[];
  searchHistory: SearchHistoryEntry[];
  onDeleteHistory?: (entryId: string) => void;
  onSelectMedia: (mediaId: string) => void;
}

export const SearchBar: React.FC<SearchBarProps> = ({
  query,
  onQueryChange,
  onSubmitSearch,
  onAiSearch,
  aiSearching,
  catalog,
  remoteSuggestions = [],
  searchHistory,
  onDeleteHistory,
  onSelectMedia,
}) => {
  const [focused, setFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);

  const suggestions = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return [];
    const aliases: Record<string, string[]> = {
      funny: ['comedy', 'parody', 'sitcom'],
      scary: ['horror', 'thriller'],
      cartoon: ['animation'],
      love: ['romance'],
      space: ['sci-fi', 'science fiction'],
    };
    const aliasMatches = aliases[trimmed] || [];
    const seen = new Set<string>();
    const out: MediaItem[] = [];

    const matchesItem = (item: MediaItem) =>
      item.title.toLowerCase().includes(trimmed) ||
      item.authorOrCreator.toLowerCase().includes(trimmed) ||
      item.genres.some((g) => {
        const gl = g.toLowerCase();
        return gl.includes(trimmed) || aliasMatches.some((a) => gl.includes(a));
      });

    for (const item of catalog) {
      if (out.length >= 6) break;
      if (!seen.has(item.id) && matchesItem(item)) {
        seen.add(item.id);
        out.push(item);
      }
    }
    for (const item of remoteSuggestions) {
      if (out.length >= 6) break;
      if (!seen.has(item.id) && matchesItem(item)) {
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [catalog, remoteSuggestions, query]);

  const recentItems = useMemo(
    () => (!query.trim() ? searchHistory.slice(0, 6) : []),
    [query, searchHistory]
  );

  const showDropdown =
    focused && (suggestions.length > 0 || recentItems.length > 0);

  const totalItems = query.trim() ? suggestions.length : recentItems.length;

  useEffect(() => {
    setActiveIndex(-1);
  }, [query, focused]);

  useEffect(() => {
    if (!focused) return;
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setFocused(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFocused(false);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [focused]);

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!showDropdown || totalItems === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % totalItems);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? totalItems - 1 : prev - 1));
    } else if (e.key === 'Enter' && activeIndex >= 0) {
      e.preventDefault();
      if (query.trim() && suggestions[activeIndex]) {
        setFocused(false);
        onSelectMedia(suggestions[activeIndex].id);
      } else if (!query.trim() && recentItems[activeIndex]) {
        const entry = recentItems[activeIndex];
        onQueryChange(entry.query);
        onSubmitSearch(entry.query);
        setFocused(false);
      }
    }
  };

  return (
    <div ref={containerRef} className="relative w-full">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setFocused(false);
          onSubmitSearch(query);
        }}
        className={`flex items-center w-full h-13 rounded-full bg-black border px-4 gap-3 transition-colors ${
          focused ? 'border-neutral-500' : 'border-neutral-800 hover:border-neutral-700'
        }`}
      >
        <Search className="w-5 h-5 text-neutral-400 shrink-0" strokeWidth={1.75} />
        <input
          type="text"
          value={query}
          onFocus={() => setFocused(true)}
          onKeyDown={handleInputKeyDown}
          onChange={(e) => {
            setFocused(true);
            onQueryChange(e.target.value);
          }}
          placeholder="Search movies, TV shows, anime, music, courses, PDFs..."
          className="flex-1 bg-transparent text-sm sm:text-base text-white placeholder:text-neutral-500 focus:outline-none min-w-0"
        />
        {query && (
          <button
            type="button"
            onClick={() => onQueryChange('')}
            aria-label="Clear search"
            className="min-w-[36px] min-h-[36px] flex items-center justify-center text-neutral-400 hover:text-white"
          >
            <X className="w-4 h-4" strokeWidth={1.75} />
          </button>
        )}
        <button
          type="button"
          disabled={!query.trim() || aiSearching}
          onClick={() => {
            setFocused(false);
            onAiSearch(query);
          }}
          title="AI Natural Language Search"
          className="h-9 px-3.5 rounded-full border border-neutral-800 text-xs font-medium text-white hover:bg-neutral-900 disabled:opacity-40 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
        >
          <Sparkles className="w-3.5 h-3.5" strokeWidth={1.75} />
          <span>{aiSearching ? 'Thinking' : 'AI Search'}</span>
        </button>
      </form>

      {showDropdown && (
        <div className="absolute left-0 right-0 top-15 z-40 bg-black border border-neutral-800 rounded-2xl shadow-[0_16px_48px_rgba(0,0,0,0.9)] max-h-80 overflow-y-auto divide-y divide-neutral-900">
          {query.trim() && suggestions.length > 0 && (
            <div>
              <div className="px-4 py-2 text-[11px] font-medium text-neutral-500 bg-neutral-950/60">
                Suggestions
              </div>
              <div className="divide-y divide-neutral-900/70">
                {suggestions.map((item, idx) => (
                  <button
                    key={item.id}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => {
                      setFocused(false);
                      onSelectMedia(item.id);
                    }}
                    className={`w-full min-h-[44px] px-4 py-2.5 text-left flex items-center justify-between gap-3 transition-colors ${
                      idx === activeIndex ? 'bg-neutral-900 text-white' : 'hover:bg-neutral-950'
                    }`}
                  >
                    <span className="text-sm text-white truncate">{item.title}</span>
                    <span className="text-xs text-neutral-500 shrink-0">
                      {categoryLabel(item.category)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {!query.trim() && recentItems.length > 0 && (
            <div>
              <div className="px-4 py-2 text-[11px] font-medium text-neutral-500 bg-neutral-950/60">
                Recent searches
              </div>
              <div className="divide-y divide-neutral-900/70">
                {recentItems.map((entry, idx) => (
                  <div
                    key={entry.id}
                    onMouseEnter={() => setActiveIndex(idx)}
                    className={`flex items-center justify-between px-4 min-h-[44px] transition-colors ${
                      idx === activeIndex ? 'bg-neutral-900' : 'hover:bg-neutral-950'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onQueryChange(entry.query);
                        onSubmitSearch(entry.query);
                        setFocused(false);
                      }}
                      className="flex items-center gap-2.5 py-2.5 text-sm text-neutral-300 hover:text-white flex-1 text-left truncate"
                    >
                      <Clock className="w-3.5 h-3.5 text-neutral-500 shrink-0" strokeWidth={1.75} />
                      <span className="truncate">{entry.query}</span>
                    </button>
                    {onDeleteHistory && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteHistory(entry.id);
                        }}
                        aria-label="Remove search history entry"
                        className="min-w-[36px] min-h-[36px] flex items-center justify-center text-neutral-500 hover:text-white"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
