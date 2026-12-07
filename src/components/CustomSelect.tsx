import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search, X } from 'lucide-react';

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  icon?: React.ReactNode;
}

interface CustomSelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  variant?: 'box' | 'pill' | 'compact' | 'sm' | 'md-box';
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
  searchable?: boolean;
}

interface PopoverRect {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
  placement: 'top' | 'bottom';
}

export const CustomSelect: React.FC<CustomSelectProps> = ({
  value,
  options,
  onChange,
  placeholder = 'Select',
  variant = 'box',
  ariaLabel,
  className = '',
  disabled = false,
  searchable,
}) => {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [popoverRect, setPopoverRect] = useState<PopoverRect | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const desktopMenuRef = useRef<HTMLDivElement>(null);
  const mobileSheetRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();

  const selected = useMemo(
    () => options.find((o) => o.value === value),
    [options, value]
  );

  const showSearch = searchable ?? options.length >= 10;

  const filteredOptions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        (opt.description && opt.description.toLowerCase().includes(q))
    );
  }, [options, searchQuery]);

  const computePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const gap = 6;

    const minWidth = variant === 'compact' ? 140 : 180;
    const desiredWidth = Math.min(Math.max(rect.width, minWidth), vw - margin * 2);

    // Clamp left inside viewport; if trigger sits on right half and desiredWidth > rect.width, align right edge
    let left = rect.left;
    if (left + desiredWidth > vw - margin) {
      left = Math.max(margin, rect.right - desiredWidth);
    }
    if (left < margin) {
      left = margin;
    }

    const spaceBelow = vh - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;

    if (openUpward) {
      setPopoverRect({
        bottom: vh - rect.top + gap,
        left,
        width: desiredWidth,
        maxHeight: Math.max(140, Math.min(288, spaceAbove)),
        placement: 'top',
      });
    } else {
      setPopoverRect({
        top: rect.bottom + gap,
        left,
        width: desiredWidth,
        maxHeight: Math.max(140, Math.min(288, spaceBelow)),
        placement: 'bottom',
      });
    }
  };

  useEffect(() => {
    if (!open) {
      setSearchQuery('');
      setHighlightedIndex(-1);
      return;
    }

    computePosition();
    const idx = filteredOptions.findIndex((o) => o.value === value);
    setHighlightedIndex(idx >= 0 ? idx : 0);

    let rafId = 0;
    const updatePos = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(computePosition);
    };

    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        desktopMenuRef.current?.contains(target) ||
        mobileSheetRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };

    window.addEventListener('resize', updatePos);
    window.addEventListener('scroll', updatePos, true);
    document.addEventListener('mousedown', handleClickOutside);

    // Focus search input on desktop if searchable
    if (showSearch && window.innerWidth >= 640) {
      setTimeout(() => searchInputRef.current?.focus(), 20);
    }

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('scroll', updatePos, true);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (filteredOptions.length === 0) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightedIndex((prev) => (prev + 1) % filteredOptions.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightedIndex((prev) =>
          prev <= 0 ? filteredOptions.length - 1 : prev - 1
        );
      } else if (e.key === 'Home') {
        e.preventDefault();
        setHighlightedIndex(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        setHighlightedIndex(filteredOptions.length - 1);
      } else if (e.key === 'Enter') {
        // Avoid double-triggering if focus is inside search input only when user wants to pick highlighted
        if (highlightedIndex >= 0 && highlightedIndex < filteredOptions.length) {
          e.preventDefault();
          onChange(filteredOptions[highlightedIndex].value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, filteredOptions, highlightedIndex, onChange]);

  // Keep highlighted option scrolled into view
  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    const container = desktopMenuRef.current;
    if (!container) return;
    const itemEl = container.querySelector(
      `[data-option-index="${highlightedIndex}"]`
    ) as HTMLElement | null;
    itemEl?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightedIndex]);

  const triggerStyles =
    variant === 'pill'
      ? 'h-11 px-4 rounded-full bg-black border text-sm text-white'
      : variant === 'compact'
      ? 'h-9 px-3 rounded-full bg-black border text-xs font-mono-tabular text-white'
      : variant === 'sm'
      ? 'h-9 px-3 rounded-xl bg-black border text-xs text-white'
      : variant === 'md-box'
      ? 'h-10 px-3 rounded-xl bg-black border text-xs text-white'
      : 'h-11 px-3.5 rounded-xl bg-black border text-sm text-white';

  const borderState = disabled
    ? 'border-neutral-900 opacity-50 cursor-not-allowed'
    : open
    ? 'border-neutral-400'
    : 'border-neutral-800 hover:border-neutral-600';

  const handleSelect = (val: string) => {
    onChange(val);
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <div className={`relative ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        onClick={() => {
          if (!disabled) setOpen((o) => !o);
        }}
        className={`w-full flex items-center justify-between gap-2 transition-colors focus-visible:outline-none focus-visible:border-neutral-400 ${triggerStyles} ${borderState}`}
      >
        <span className="flex items-center gap-2 min-w-0">
          {selected?.icon && (
            <span className="text-neutral-300 shrink-0">{selected.icon}</span>
          )}
          <span className={`truncate ${selected ? 'text-white' : 'text-neutral-500'}`}>
            {selected ? selected.label : placeholder}
          </span>
        </span>
        <ChevronDown
          className={`w-4 h-4 text-neutral-400 shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180 text-white' : ''
          }`}
          strokeWidth={1.75}
        />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <>
            {/* Desktop / Tablet Viewport-Aware Anchored Popover */}
            {popoverRect && (
              <div
                ref={desktopMenuRef}
                id={listboxId}
                role="listbox"
                aria-label={ariaLabel}
                style={{
                  position: 'fixed',
                  top: popoverRect.top,
                  bottom: popoverRect.bottom,
                  left: popoverRect.left,
                  width: popoverRect.width,
                }}
                className="hidden sm:flex flex-col z-[80] bg-black border border-neutral-800 rounded-2xl shadow-[0_16px_48px_rgba(0,0,0,0.9)] overflow-hidden"
              >
                {showSearch && (
                  <div className="p-2 border-b border-neutral-900 shrink-0">
                    <div className="relative flex items-center">
                      <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2.5 pointer-events-none" />
                      <input
                        ref={searchInputRef}
                        type="text"
                        value={searchQuery}
                        onChange={(e) => {
                          setSearchQuery(e.target.value);
                          setHighlightedIndex(0);
                        }}
                        placeholder="Filter options..."
                        className="w-full h-8 pl-8 pr-2.5 text-xs bg-neutral-950 border border-neutral-800 rounded-lg text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-600"
                      />
                    </div>
                  </div>
                )}

                <div
                  style={{ maxHeight: popoverRect.maxHeight }}
                  className="overflow-y-auto divide-y divide-neutral-900/80"
                >
                  {filteredOptions.length === 0 ? (
                    <div className="px-4 py-3 text-xs text-neutral-500 text-center">
                      No matching options
                    </div>
                  ) : (
                    filteredOptions.map((opt, idx) => {
                      const active = opt.value === value;
                      const highlighted = idx === highlightedIndex;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="option"
                          data-option-index={idx}
                          aria-selected={active}
                          onMouseEnter={() => setHighlightedIndex(idx)}
                          onClick={() => handleSelect(opt.value)}
                          className={`w-full px-3.5 py-2.5 text-left text-xs sm:text-sm flex items-center justify-between gap-2.5 transition-colors ${
                            active
                              ? 'bg-neutral-900/90 text-white font-medium'
                              : highlighted
                              ? 'bg-neutral-950 text-white'
                              : 'text-neutral-300 hover:bg-neutral-950 hover:text-white'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            {opt.icon && (
                              <span className="text-neutral-400 shrink-0">{opt.icon}</span>
                            )}
                            <div className="min-w-0">
                              <div className="truncate">{opt.label}</div>
                              {opt.description && (
                                <div className="text-[11px] text-neutral-500 truncate mt-0.5">
                                  {opt.description}
                                </div>
                              )}
                            </div>
                          </div>
                          {active && (
                            <Check className="w-4 h-4 text-white shrink-0" strokeWidth={2} />
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {/* Mobile Pure-Black Bottom Sheet */}
            <div
              className="sm:hidden fixed inset-0 z-[80] bg-black/80 backdrop-blur-xs flex items-end justify-center"
              onClick={() => setOpen(false)}
            >
              <div
                ref={mobileSheetRef}
                role="listbox"
                aria-label={ariaLabel}
                onClick={(e) => e.stopPropagation()}
                className="w-full max-h-[75vh] flex flex-col bg-black border-t border-neutral-800 rounded-t-3xl overflow-hidden pb-[max(0.75rem,env(safe-area-inset-bottom))]"
              >
                {/* Drag Handle */}
                <div className="pt-2.5 pb-1 flex justify-center shrink-0">
                  <div className="w-10 h-1 rounded-full bg-neutral-700" />
                </div>

                {/* Sheet Header */}
                <div className="flex items-center justify-between px-5 py-2.5 border-b border-neutral-900 shrink-0">
                  <span className="text-sm font-semibold text-white truncate">
                    {ariaLabel || placeholder}
                  </span>
                  <button
                    type="button"
                    onClick={() => setOpen(false)}
                    aria-label="Close menu"
                    className="w-9 h-9 -mr-1.5 rounded-full flex items-center justify-center text-neutral-400 hover:text-white hover:bg-neutral-900 transition-colors"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {/* Optional Search */}
                {showSearch && (
                  <div className="px-4 py-2.5 border-b border-neutral-900 shrink-0">
                    <div className="relative flex items-center">
                      <Search className="w-4 h-4 text-neutral-500 absolute left-3 pointer-events-none" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Filter options..."
                        className="w-full h-10 pl-9 pr-3 text-sm bg-neutral-950 border border-neutral-800 rounded-xl text-white placeholder:text-neutral-500 focus:outline-none focus:border-neutral-600"
                      />
                    </div>
                  </div>
                )}

                {/* Scrollable Options */}
                <div className="overflow-y-auto divide-y divide-neutral-900">
                  {filteredOptions.length === 0 ? (
                    <div className="px-5 py-6 text-sm text-neutral-500 text-center">
                      No matching options
                    </div>
                  ) : (
                    filteredOptions.map((opt) => {
                      const active = opt.value === value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onClick={() => handleSelect(opt.value)}
                          className={`w-full min-h-[50px] px-5 py-3 text-left text-sm flex items-center justify-between gap-3 transition-colors ${
                            active
                              ? 'bg-neutral-900/70 text-white font-medium'
                              : 'text-neutral-300 active:bg-neutral-950'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            {opt.icon && (
                              <span className="text-neutral-400 shrink-0">{opt.icon}</span>
                            )}
                            <div className="min-w-0">
                              <div className="truncate">{opt.label}</div>
                              {opt.description && (
                                <div className="text-xs text-neutral-500 truncate mt-0.5">
                                  {opt.description}
                                </div>
                              )}
                            </div>
                          </div>
                          {active && (
                            <Check className="w-4 h-4 text-white shrink-0" strokeWidth={2} />
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </>,
          document.body
        )}
    </div>
  );
};
