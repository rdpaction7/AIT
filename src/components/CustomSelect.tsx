import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface SelectOption {
  value: string;
  label: string;
}

interface CustomSelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  variant?: 'box' | 'pill' | 'compact';
  ariaLabel?: string;
  className?: string;
}

export const CustomSelect: React.FC<CustomSelectProps> = ({
  value,
  options,
  onChange,
  placeholder = 'Select',
  variant = 'box',
  ariaLabel,
  className = '',
}) => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const selected = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', handleKey);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      window.removeEventListener('keydown', handleKey);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [open]);

  const triggerStyles =
    variant === 'pill'
      ? 'h-11 px-4 rounded-full bg-black border border-neutral-800 text-sm text-white hover:border-neutral-600'
      : variant === 'compact'
      ? 'h-9 px-3.5 rounded-full bg-black border border-neutral-800 text-xs font-mono-tabular text-white hover:border-neutral-600'
      : 'h-11 px-3.5 rounded-xl bg-black border border-neutral-800 text-sm text-white hover:border-neutral-600';

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((o) => !o)}
        className={`w-full flex items-center justify-between gap-2 transition-colors focus-visible:outline-none focus-visible:border-neutral-500 ${triggerStyles}`}
      >
        <span className="truncate">{selected ? selected.label : placeholder}</span>
        <ChevronDown
          className={`w-4 h-4 text-neutral-400 shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
          strokeWidth={1.75}
        />
      </button>

      {open && (
        <>
          {/* Desktop / Tablet Anchored Popover */}
          <div
            role="listbox"
            aria-label={ariaLabel}
            className="hidden sm:block absolute left-0 right-0 mt-1.5 z-50 min-w-[160px] max-h-64 overflow-y-auto bg-black border border-neutral-800 rounded-2xl divide-y divide-neutral-900"
          >
            {options.map((opt) => {
              const active = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`w-full px-4 py-3 text-left text-sm flex items-center justify-between gap-3 transition-colors ${
                    active
                      ? 'bg-neutral-950 text-white font-medium'
                      : 'text-neutral-300 hover:bg-neutral-950 hover:text-white'
                  }`}
                >
                  <span className="truncate">{opt.label}</span>
                  {active && <Check className="w-4 h-4 text-white shrink-0" strokeWidth={2} />}
                </button>
              );
            })}
          </div>

          {/* Mobile Pure-Black Bottom Sheet */}
          <div
            className="sm:hidden fixed inset-0 z-50 bg-black/80 flex items-end justify-center p-3"
            onClick={() => setOpen(false)}
          >
            <div
              role="listbox"
              aria-label={ariaLabel}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-h-[65vh] overflow-y-auto bg-black border border-neutral-800 rounded-2xl divide-y divide-neutral-900"
            >
              {options.map((opt) => {
                const active = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                    className={`w-full min-h-[48px] px-5 py-3.5 text-left text-sm flex items-center justify-between gap-3 transition-colors ${
                      active ? 'bg-neutral-950 text-white font-medium' : 'text-neutral-300'
                    }`}
                  >
                    <span className="truncate">{opt.label}</span>
                    {active && <Check className="w-4 h-4 text-white shrink-0" strokeWidth={2} />}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}
    </div>
  );
};
