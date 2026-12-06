import React, { useMemo, useState } from 'react';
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
  searchHistory,
  onDeleteHistory,
  onSelectMedia,
}) => {
  const [focused, setFocused] = useState(false);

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
    return catalog
      .filter(
        (item) =>
          item.title.toLowerCase().includes(trimmed) ||
          item.authorOrCreator.toLowerCase().includes(trimmed) ||
          item.genres.some((g) => {
            const gl = g.toLowerCase();
            return gl.includes(trimmed) || aliasMatches.some((a) => gl.includes(a));
          })
      )
      .slice(0, 5);
  }, [catalog, query]);

  const showDropdown =
    focused && (suggestions.length > 0 || (!query.trim() && searchHistory.length > 0));

  return (
    <div className="relative w-full">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setFocused(false);
          onSubmitSearch(query);
        }}
        className="flex items-center w-full h-13 rounded-full bg-black border border-neutral-800 focus-within:border-neutral-500 px-4 gap-3 transition-colors"
      >
        <Search className="w-5 h-5 text-neutral-400 shrink-0" strokeWidth={1.75} />
        <input
          type="text"
          value={query}
          onFocus={() => setFocused(true)}
          onBlur={() => setTimeout(() => setFocused(false), 180)}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search movies, music, courses, PDFs, or ask AI..."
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
        <div className="absolute left-0 right-0 top-15 z-30 bg-black border border-neutral-800 rounded-2xl overflow-hidden">
          {query.trim() && suggestions.length > 0 && (
            <div className="py-1">
              <div className="px-4 py-2 text-[11px] text-neutral-500">Suggestions</div>
              {suggestions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onMouseDown={() => {
                    setFocused(false);
                    onSelectMedia(item.id);
                  }}
                  className="w-full px-4 py-2.5 text-left flex items-center justify-between hover:bg-neutral-950 transition-colors"
                >
                  <span className="text-sm text-white truncate">{item.title}</span>
                  <span className="text-xs text-neutral-500 ml-3 shrink-0">
                    {categoryLabel(item.category)}
                  </span>
                </button>
              ))}
            </div>
          )}

          {!query.trim() && searchHistory.length > 0 && (
            <div className="py-1">
              <div className="px-4 py-2 text-[11px] text-neutral-500">Recent searches</div>
              {searchHistory.slice(0, 6).map((entry) => (
                <div
                  key={entry.id}
                  className="flex items-center justify-between px-4 py-2 hover:bg-neutral-950 transition-colors"
                >
                  <button
                    type="button"
                    onMouseDown={() => {
                      onQueryChange(entry.query);
                      onSubmitSearch(entry.query);
                      setFocused(false);
                    }}
                    className="flex items-center gap-2.5 text-sm text-neutral-300 hover:text-white flex-1 text-left truncate"
                  >
                    <Clock className="w-3.5 h-3.5 text-neutral-500 shrink-0" strokeWidth={1.75} />
                    <span className="truncate">{entry.query}</span>
                  </button>
                  {onDeleteHistory && (
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        onDeleteHistory(entry.id);
                      }}
                      aria-label="Remove search history entry"
                      className="p-1 text-neutral-500 hover:text-white"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
