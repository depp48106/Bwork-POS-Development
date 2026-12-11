import React, { useEffect, useRef } from 'react';

/**
 * Full-width realistic header snowfall adapted from POS FestiveSnowOverlay.
 * - Falls top-to-bottom across 100% of header width (left edge to right edge)
 * - Mixes soft multi-depth snow dots and delicate 6-pointed crystals
 * - Gentle angled wind drift + varied sizes/speeds
 * - Strictly non-interactive (pointer-events: none)
 * - Stops snowfall cleanly when prefers-reduced-motion: reduce is enabled
 */
export default function HeaderSnowCanvas() {
  const canvasRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reducedMotion = motionQuery.matches;
    let rafId = null;
    let lastTs = 0;

    const state = {
      width: 0,
      height: 0,
      flakes: [],
      elapsed: 0
    };

    const getFlakeCount = (w) => {
      if (w < 480) return 36;
      if (w < 900) return 54;
      return 74;
    };

    const createFlake = (w, h, isCrystal, randomY = false) => {
      const depth = 0.35 + Math.random() * 0.65; // 0.35 (far) -> 1.0 (near)
      return {
        x: Math.random() * w,
        y: randomY ? Math.random() * h : -(2 + Math.random() * 14),
        depth,
        isCrystal,
        radius: isCrystal ? 0 : (0.95 + depth * 1.45),
        crystalRadius: isCrystal ? (2.8 + depth * 2.2) : 0,
        // ~Half speed with varied per-flake pace and gentle diagonal drift
        vy: (5.5 + depth * 11) * (0.76 + Math.random() * 0.48),
        vx: (2 + depth * 4) * (0.7 + Math.random() * 0.6),
        swayAmp: 1.8 + depth * 3.0,
        swayFreq: 0.45 + Math.random() * 0.55,
        phase: Math.random() * Math.PI * 2,
        angle: Math.random() * Math.PI * 2,
        spin: (Math.random() - 0.5) * 0.35,
        alpha: 0.42 + depth * 0.48
      };
    };

    const drawSoftFlake = (x, y, radius, alpha) => {
      const outerR = radius * 1.95;
      const grad = ctx.createRadialGradient(x, y, 0, x, y, outerR);
      grad.addColorStop(0, `rgba(250, 253, 255, ${Math.min(0.95, alpha).toFixed(3)})`);
      grad.addColorStop(0.45, `rgba(214, 238, 255, ${(alpha * 0.7).toFixed(3)})`);
      grad.addColorStop(1, 'rgba(186, 230, 253, 0)');
      ctx.beginPath();
      ctx.arc(x, y, outerR, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
    };

    const drawCrystalFlake = (x, y, r, angle, alpha) => {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.strokeStyle = `rgba(232, 246, 255, ${Math.min(0.9, alpha * 0.94).toFixed(3)})`;
      ctx.lineWidth = Math.max(0.75, r * 0.16);
      ctx.lineCap = 'round';
      ctx.shadowColor = 'rgba(186, 230, 253, 0.48)';
      ctx.shadowBlur = 2.5;

      for (let arm = 0; arm < 6; arm++) {
        ctx.save();
        ctx.rotate((arm * Math.PI) / 3);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -r);
        const bStart = -r * 0.6;
        const bLen = r * 0.28;
        ctx.moveTo(0, bStart);
        ctx.lineTo(-bLen * 0.75, bStart - bLen * 0.65);
        ctx.moveTo(0, bStart);
        ctx.lineTo(bLen * 0.75, bStart - bLen * 0.65);
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    };

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      const rect = parent.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width));
      const height = Math.max(1, Math.round(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      state.width = width;
      state.height = height;

      const targetCount = getFlakeCount(width);
      while (state.flakes.length < targetCount) {
        const idx = state.flakes.length;
        state.flakes.push(createFlake(width, height, idx % 5 === 0, true));
      }
      if (state.flakes.length > targetCount) {
        state.flakes.length = targetCount;
      }
    };

    const renderFrame = () => {
      const { width, height, flakes } = state;
      if (!width || !height) return;
      ctx.clearRect(0, 0, width, height);
      if (reducedMotion) {
        // Stop snowfall cleanly for prefers-reduced-motion
        canvas.dataset.snowPaused = 'true';
        return;
      }
      canvas.dataset.snowPaused = 'false';
      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        if (f.y < -10 || f.y > height + 10) continue;
        if (f.isCrystal) {
          drawCrystalFlake(f.x, f.y, f.crystalRadius, f.angle, f.alpha);
        } else {
          drawSoftFlake(f.x, f.y, f.radius, f.alpha);
        }
      }
    };

    const step = (ts) => {
      if (reducedMotion) {
        renderFrame();
        rafId = null;
        return;
      }
      if (!lastTs) lastTs = ts;
      const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;
      state.elapsed += dt;

      const { width, height, flakes } = state;
      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        const sway = Math.sin(state.elapsed * f.swayFreq + f.phase) * f.swayAmp;
        f.y += f.vy * dt;
        f.x += (f.vx + sway * 0.45) * dt;
        if (f.isCrystal) {
          f.angle += f.spin * dt;
        }
        if (f.y > height + 8) {
          f.y = -(4 + Math.random() * 10);
          f.x = Math.random() * width;
        }
        if (f.x > width + 8) {
          f.x = -6;
        } else if (f.x < -8) {
          f.x = width + 6;
        }
      }

      renderFrame();
      rafId = window.requestAnimationFrame(step);
    };

    const handleMotionChange = (e) => {
      reducedMotion = e.matches;
      if (reducedMotion) {
        if (rafId) window.cancelAnimationFrame(rafId);
        rafId = null;
        renderFrame();
      } else if (!rafId) {
        lastTs = 0;
        rafId = window.requestAnimationFrame(step);
      }
    };

    resize();
    renderFrame();
    if (!reducedMotion) {
      rafId = window.requestAnimationFrame(step);
    }

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    if (ro && canvas.parentElement) ro.observe(canvas.parentElement);
    window.addEventListener('resize', resize);
    if (motionQuery.addEventListener) {
      motionQuery.addEventListener('change', handleMotionChange);
    }

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
      window.removeEventListener('resize', resize);
      if (motionQuery.removeEventListener) {
        motionQuery.removeEventListener('change', handleMotionChange);
      }
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className="header-snow-canvas"
      data-testid="header-snow-canvas"
      aria-hidden="true"
    />
  );
}
