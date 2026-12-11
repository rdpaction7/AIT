import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Radiation, Terminal } from 'lucide-react';

interface RadioactiveEventOverlayProps {
  active: boolean;
}

const HACKED_ERRORS = [
  {
    code: 'ERR_0xRAD_77',
    title: 'CORE CONTAINMENT BREACH',
    detail: 'ROOT_OVERRIDE -> OWNER::RADIOACTIVE // SECTOR 09 COMPROMISED',
  },
  {
    code: 'KERNEL_PANIC_0x4F',
    title: 'GEIGER TELEMETRY OVERFLOW',
    detail: 'RADIATION LEVEL 9,482 mSv/hr // MEMORY_CELLS MUTATING',
  },
  {
    code: 'SYS_FAULT // 0xDEAD',
    title: 'UNAUTHORIZED KERNEL INJECTION',
    detail: 'STREAM_DECRYPTOR HOOKED // HASH CORRUPTED [0x99F1A]',
  },
  {
    code: 'NET_BREACH_403',
    title: 'FIREWALL MELTDOWN DETECTED',
    detail: 'ALL NODES INFECTED // FALLOUT PROTOCOL ENGAGED',
  },
  {
    code: 'ERR_CRITICAL_0x9A',
    title: 'RADIOACTIVE PAYLOAD ACTIVE',
    detail: 'SIGNATURE VERIFIED: RADIOACTIVE // SYSTEM INTEGRITY 0%',
  },
];

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  alpha: number;
  color: string;
  pulseOffset: number;
}

export const RadioactiveEventOverlay: React.FC<RadioactiveEventOverlayProps> = ({ active }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [errorIdx, setErrorIdx] = useState(0);
  const [glitchFlash, setGlitchFlash] = useState(false);
  const [radiationLevel, setRadiationLevel] = useState(9482);

  useEffect(() => {
    if (!active) return;

    const errTimer = window.setInterval(() => {
      setErrorIdx((prev) => (prev + 1) % HACKED_ERRORS.length);
      setRadiationLevel(8800 + Math.floor(Math.random() * 1950));
      setGlitchFlash(true);
      window.setTimeout(() => setGlitchFlash(false), 180);
    }, 3400);

    return () => window.clearInterval(errTimer);
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    let width = (canvas.width = window.innerWidth);
    let height = (canvas.height = window.innerHeight);

    const onResize = () => {
      width = canvas.width = window.innerWidth;
      height = canvas.height = window.innerHeight;
    };
    window.addEventListener('resize', onResize);

    const palette = ['#39ff14', '#9eff7a', '#00ffaa', '#6dff3d'];
    const particleCount = Math.min(85, Math.max(40, Math.floor((width * height) / 18000)));
    const particles: Particle[] = Array.from({ length: particleCount }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 0.75,
      vy: -0.45 - Math.random() * 1.15,
      size: 1.2 + Math.random() * 2.8,
      alpha: 0.25 + Math.random() * 0.65,
      color: palette[Math.floor(Math.random() * palette.length)],
      pulseOffset: Math.random() * Math.PI * 2,
    }));

    let rafId = 0;
    let tick = 0;

    const draw = () => {
      tick += 0.04;
      ctx.clearRect(0, 0, width, height);

      for (const p of particles) {
        if (!prefersReduced) {
          p.x += p.vx + Math.sin(tick + p.pulseOffset) * 0.22;
          p.y += p.vy;
          if (p.y < -12) {
            p.y = height + 12;
            p.x = Math.random() * width;
          }
          if (p.x < -12) p.x = width + 12;
          if (p.x > width + 12) p.x = -12;
        }

        const glowAlpha = Math.max(
          0.12,
          Math.min(0.95, p.alpha * (0.65 + 0.35 * Math.sin(tick * 1.8 + p.pulseOffset)))
        );

        ctx.save();
        ctx.globalAlpha = glowAlpha;
        ctx.fillStyle = p.color;
        ctx.shadowColor = '#39ff14';
        ctx.shadowBlur = p.size * 4;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Occasional horizontal glitch tear lines
      if (!prefersReduced && Math.random() < 0.14) {
        const y = Math.random() * height;
        const h = 1 + Math.random() * 3;
        const x = Math.random() * width * 0.5;
        const w = 80 + Math.random() * (width * 0.45);
        ctx.fillStyle = Math.random() < 0.5 ? 'rgba(57, 255, 20, 0.24)' : 'rgba(0, 255, 204, 0.2)';
        ctx.fillRect(x, y, w, h);
      }

      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
    };
  }, [active]);

  if (!active) return null;

  const currentErr = HACKED_ERRORS[errorIdx];

  return (
    <>
      {/* Radioactive Particle & Glitch Canvas */}
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-[85]"
      />

      {/* Toxic Vignette + Scanlines + Chromatic Glitch Flash */}
      <div
        aria-hidden="true"
        className={`pointer-events-none fixed inset-0 z-[84] ait-scanlines transition-opacity duration-150 ${
          glitchFlash ? 'opacity-100' : 'opacity-70'
        }`}
        style={{
          boxShadow: 'inset 0 0 110px rgba(57, 255, 20, 0.24)',
          background: glitchFlash
            ? 'linear-gradient(90deg, rgba(57,255,20,0.12) 0%, transparent 45%, rgba(0,255,204,0.1) 100%)'
            : 'radial-gradient(circle at 50% 0%, rgba(57, 255, 20, 0.08), transparent 60%)',
        }}
      />

      {/* Top Hazard Status Strip (Non-blocking) */}
      <div className="pointer-events-none fixed top-1 inset-x-0 z-[90] flex justify-center px-3">
        <div className="ait-radioactive-hud-flicker inline-flex items-center gap-2 rounded-full border border-[#39ff14]/60 bg-black/90 px-3 py-1 text-[10px] sm:text-[11px] font-mono-tabular text-[#39ff14] shadow-[0_0_20px_rgba(57,255,20,0.35)] max-w-[94vw]">
          <Radiation className="w-3.5 h-3.5 animate-spin shrink-0" style={{ animationDuration: '5s' }} />
          <span className="truncate font-semibold tracking-wider">
            RADIOACTIVE EVENT ACTIVE · {radiationLevel} mSv/h · SYSTEM OVERRIDE
          </span>
        </div>
      </div>

      {/* Hacked Terminal Glitch Error Alert (Non-blocking corner HUD) */}
      <div className="pointer-events-none fixed bottom-20 md:bottom-5 right-3 sm:right-5 z-[90] w-[calc(100vw-1.5rem)] max-w-[320px]">
        <div
          className={`rounded-xl border border-[#39ff14]/65 bg-[#031003]/95 backdrop-blur-md p-3 shadow-[0_0_28px_rgba(57,255,20,0.28)] font-mono-tabular transition-transform duration-100 ${
            glitchFlash ? 'translate-x-1 -translate-y-0.5 skew-x-1' : ''
          }`}
        >
          <div className="flex items-center justify-between gap-2 text-[10px] text-[#9eff7a] border-b border-[#39ff14]/25 pb-1.5 mb-1.5">
            <span className="inline-flex items-center gap-1.5 font-bold">
              <Terminal className="w-3 h-3 text-[#39ff14]" />
              <span>{currentErr.code}</span>
            </span>
            <span className="inline-flex items-center gap-1 text-[#ff3b5c] font-semibold animate-pulse">
              <AlertTriangle className="w-3 h-3" />
              <span>BREACH</span>
            </span>
          </div>
          <div className="text-[11px] font-bold text-[#39ff14] tracking-wide truncate">
            {currentErr.title}
          </div>
          <div className="text-[10px] text-[#9eff7a]/85 leading-snug mt-0.5 break-words">
            {currentErr.detail}
          </div>
        </div>
      </div>
    </>
  );
};
