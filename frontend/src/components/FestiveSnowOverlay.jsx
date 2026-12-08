import React, { useEffect, useRef } from 'react';

const BIN_WIDTH = 4;

function getSnowConfig(width) {
  const isMobile = width < 768;
  return {
    isMobile,
    flakeCount: isMobile ? 48 : 92,
    maxPileHeight: isMobile ? 7 : 12,
    minDeposit: isMobile ? 0.85 : 1.45,
    maxDeposit: isMobile ? 1.45 : 2.35,
    depositSpread: isMobile ? 24 : 38
  };
}

/**
 * Multi-depth flake factory:
 * - Far (depth < 0.35): small, faint, slow fall
 * - Mid (0.35..0.72): medium, translucent, gentle drift
 * - Near (depth >= 0.72): slightly larger, soft feathered edge, slightly faster wind drift
 */
function createFlake(width, height, isCrystal = false) {
  const depth = Math.random(); // 0 = far, 1 = near
  const radius = 0.85 + depth * 2.45; // 0.85px (far) -> 3.3px (near)
  const speedScale = 0.55 + depth * 0.95; // distinct fall rhythm by depth
  return {
    x: Math.random() * width,
    y: -(4 + Math.random() * 28),
    depth,
    radius,
    isCrystal,
    crystalRadius: isCrystal ? 4.4 + depth * 3.6 : 0,
    angle: Math.random() * Math.PI * 2,
    rotSpeed: isCrystal ? (Math.random() < 0.5 ? -1 : 1) * (0.18 + Math.random() * 0.26) : 0,
    // Calm ~60% overall speed, layered by depth
    vy: (12 + Math.random() * 14) * speedScale,
    vx: (2.6 + Math.random() * 4.4) * speedScale,
    swayAmp: (1.6 + Math.random() * 3.2) * (0.6 + depth * 0.6),
    swayFreq: 0.35 + Math.random() * 0.55,
    phase: Math.random() * Math.PI * 2,
    alpha: 0.24 + depth * 0.56 + Math.random() * 0.08
  };
}

function buildOrganicCaps(numBins, maxH) {
  const caps = new Float32Array(numBins);
  for (let i = 0; i < numBins; i++) {
    const t = i / Math.max(1, numBins - 1);
    const wave =
      0.5 +
      0.24 * Math.sin(t * Math.PI * 4.8 + 0.6) +
      0.16 * Math.sin(t * Math.PI * 10.9 + 2.2) +
      0.1 * Math.cos(t * Math.PI * 18.1 + 0.4);
    const factor = 0.62 + 0.38 * Math.max(0, Math.min(1, wave));
    caps[i] = maxH * factor;
  }
  return caps;
}

/**
 * Full-viewport non-intrusive snowfall & fluffy bottom snowdrift overlay for POS.
 * - Multi-depth particles (far/mid/near) with soft feathered radial edges (no harsh rings).
 * - Light Mode: pure airy snow core with soft pale blue-gray halo/shadow so it reads cleanly on white UI.
 * - Dark Mode: luminous ice-white core with pale frost glow.
 * - Flakes stop at the snowbank surface and blend smoothly into continuous low dunes.
 * - Respects prefers-reduced-motion and pauses when browser tab is hidden.
 */
export default function FestiveSnowOverlay({ theme = 'light', includeCrystals = false }) {
  const canvasRef = useRef(null);
  const themeRef = useRef(theme);
  const includeCrystalsRef = useRef(includeCrystals);
  includeCrystalsRef.current = includeCrystals;

  const stateRef = useRef({
    width: 0,
    height: 0,
    numBins: 0,
    pile: new Float32Array(0),
    caps: new Float32Array(0),
    flakes: [],
    landings: 0,
    elapsed: 0,
    lastAttrSync: 0
  });

  themeRef.current = theme;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof window === 'undefined') return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const motionQuery = window.matchMedia
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

    let rafId = null;
    let lastTs = null;

    const resizeCanvas = () => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const cfg = getSnowConfig(width);
      const nextBins = Math.ceil(width / BIN_WIDTH) + 2;
      const st = stateRef.current;

      const nextPile = new Float32Array(nextBins);
      const nextCaps = buildOrganicCaps(nextBins, cfg.maxPileHeight);
      if (st.numBins > 1 && st.pile.length === st.numBins) {
        for (let i = 0; i < nextBins; i++) {
          const srcIdx = Math.min(
            st.numBins - 1,
            Math.round((i / Math.max(1, nextBins - 1)) * (st.numBins - 1))
          );
          nextPile[i] = Math.min(st.pile[srcIdx], nextCaps[i]);
        }
      }

      st.width = width;
      st.height = height;
      st.numBins = nextBins;
      st.pile = nextPile;
      st.caps = nextCaps;

      while (st.flakes.length < cfg.flakeCount) {
        const idx = st.flakes.length;
        // ~1 crystal per 7 round snow dots when includeCrystals is enabled (Login & Loading)
        const isCrystal = includeCrystalsRef.current && idx % 7 === 0;
        st.flakes.push(createFlake(width, height, isCrystal));
      }
      if (st.flakes.length > cfg.flakeCount) {
        st.flakes.length = cfg.flakeCount;
      }
      if (st.elapsed === 0) {
        for (let i = 0; i < st.flakes.length; i++) {
          st.flakes[i].y = -(Math.random() * height * 0.5) + (i % 3 === 0 ? Math.random() * height * 0.45 : 0);
        }
      }
    };

    const depositSnowAt = (x, depth) => {
      const st = stateRef.current;
      if (st.numBins === 0) return;
      const cfg = getSnowConfig(st.width);
      const centerBin = x / BIN_WIDTH;
      const spreadBins = cfg.depositSpread / BIN_WIDTH;
      const depthWeight = 0.65 + depth * 0.55;
      const deposit = (cfg.minDeposit + Math.random() * (cfg.maxDeposit - cfg.minDeposit)) * depthWeight;

      const minBin = Math.max(0, Math.floor(centerBin - spreadBins * 2.3));
      const maxBin = Math.min(st.numBins - 1, Math.ceil(centerBin + spreadBins * 2.3));

      for (let b = minBin; b <= maxBin; b++) {
        const dist = (b - centerBin) / spreadBins;
        const gain = deposit * Math.exp(-0.5 * dist * dist);
        const cap = st.caps[b];
        if (st.pile[b] < cap) {
          const headroom = (cap - st.pile[b]) / cap;
          st.pile[b] = Math.min(cap, st.pile[b] + gain * (0.32 + 0.68 * headroom));
        }
      }

      // Gentle neighbor relaxation to keep snowbank mounds soft & continuous
      for (let b = Math.max(1, minBin); b < Math.min(st.numBins - 1, maxBin); b++) {
        const smoothed = (st.pile[b - 1] + st.pile[b] * 2.4 + st.pile[b + 1]) / 4.4;
        st.pile[b] = Math.min(st.caps[b], smoothed);
      }

      st.landings += 1;
    };

    const drawSoftFlake = (x, y, radius, alpha, isDark) => {
      const outerR = radius * 1.95;
      const grad = ctx.createRadialGradient(x, y, 0, x, y, outerR);
      if (isDark) {
        grad.addColorStop(0, `rgba(248, 252, 255, ${Math.min(0.95, alpha).toFixed(3)})`);
        grad.addColorStop(0.45, `rgba(219, 238, 255, ${(alpha * 0.68).toFixed(3)})`);
        grad.addColorStop(1, 'rgba(186, 230, 253, 0)');
      } else {
        // Light Mode: airy snow-white center blending into a soft pale blue-gray shadow halo (no harsh dark ring)
        grad.addColorStop(0, `rgba(255, 255, 255, ${Math.min(0.95, alpha * 1.05).toFixed(3)})`);
        grad.addColorStop(0.42, `rgba(176, 202, 226, ${(alpha * 0.72).toFixed(3)})`);
        grad.addColorStop(0.75, `rgba(134, 166, 198, ${(alpha * 0.34).toFixed(3)})`);
        grad.addColorStop(1, 'rgba(134, 166, 198, 0)');
      }
      ctx.beginPath();
      ctx.arc(x, y, outerR, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
    };

    const drawCrystalFlake = (x, y, r, angle, alpha, isDark) => {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.strokeStyle = isDark
        ? `rgba(232, 246, 255, ${Math.min(0.9, alpha * 0.95).toFixed(3)})`
        : `rgba(116, 152, 186, ${Math.min(0.82, alpha * 0.88).toFixed(3)})`;
      ctx.lineWidth = Math.max(0.85, r * 0.14);
      ctx.lineCap = 'round';
      ctx.shadowColor = isDark ? 'rgba(186, 230, 253, 0.42)' : 'rgba(255, 255, 255, 0.78)';
      ctx.shadowBlur = isDark ? 3 : 2;

      for (let arm = 0; arm < 6; arm++) {
        ctx.save();
        ctx.rotate((arm * Math.PI) / 3);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -r);
        // Delicate V-branch near outer third of each arm
        const bStart = -r * 0.62;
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

    const drawFrame = (isReducedMotion) => {
      const st = stateRef.current;
      const { width, height, numBins, pile, flakes } = st;
      if (!width || !height) return;

      const isDark = themeRef.current === 'dark' || document.documentElement.getAttribute('data-theme') === 'dark';
      ctx.clearRect(0, 0, width, height);

      // 1. Multi-depth soft falling snowflakes (+ 6-pointed rotating crystals on Login & Loading)
      let crystalCount = 0;
      if (isReducedMotion) {
        for (let i = 0; i < Math.min(26, flakes.length); i++) {
          const f = flakes[i];
          const staticY = ((i * 79) % Math.max(1, height - 40)) + 20;
          if (f.isCrystal) {
            crystalCount++;
            drawCrystalFlake(f.x, staticY, f.crystalRadius, f.angle, f.alpha * 0.75, isDark);
          } else {
            drawSoftFlake(f.x, staticY, f.radius, f.alpha * 0.75, isDark);
          }
        }
      } else {
        for (let i = 0; i < flakes.length; i++) {
          const f = flakes[i];
          if (f.isCrystal) crystalCount++;
          if (f.y < -14 || f.y > height + 10) continue;
          if (f.isCrystal) {
            drawCrystalFlake(f.x, f.y, f.crystalRadius, f.angle, f.alpha, isDark);
          } else {
            drawSoftFlake(f.x, f.y, f.radius, f.alpha, isDark);
          }
        }
      }

      // 2. Fluffy continuous bottom snowbank with soft highlight & ambient shadow
      let maxPile = 0;
      for (let i = 0; i < numBins; i++) {
        if (pile[i] > maxPile) maxPile = pile[i];
      }

      if (maxPile > 0.15 && numBins > 1) {
        const traceTopContour = () => {
          ctx.moveTo(0, height - pile[0]);
          for (let i = 0; i < numBins - 1; i++) {
            const x0 = i * BIN_WIDTH;
            const y0 = height - pile[i];
            const x1 = (i + 1) * BIN_WIDTH;
            const y1 = height - pile[i + 1];
            ctx.quadraticCurveTo(x0, y0, (x0 + x1) * 0.5, (y0 + y1) * 0.5);
          }
          ctx.lineTo((numBins - 1) * BIN_WIDTH, height - pile[numBins - 1]);
        };

        // Main snowbank body with soft upward ambient shadow
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(0, height);
        ctx.lineTo(0, height - pile[0]);
        for (let i = 0; i < numBins - 1; i++) {
          const x0 = i * BIN_WIDTH;
          const y0 = height - pile[i];
          const x1 = (i + 1) * BIN_WIDTH;
          const y1 = height - pile[i + 1];
          ctx.quadraticCurveTo(x0, y0, (x0 + x1) * 0.5, (y0 + y1) * 0.5);
        }
        const lastX = (numBins - 1) * BIN_WIDTH;
        ctx.lineTo(lastX, height - pile[numBins - 1]);
        ctx.lineTo(lastX, height);
        ctx.closePath();

        const grad = ctx.createLinearGradient(0, height - maxPile - 2, 0, height);
        if (isDark) {
          ctx.shadowColor = 'rgba(186, 230, 253, 0.28)';
          ctx.shadowBlur = 7;
          ctx.shadowOffsetX = 0;
          ctx.shadowOffsetY = -1.5;
          grad.addColorStop(0, 'rgba(248, 252, 255, 0.94)');
          grad.addColorStop(0.5, 'rgba(219, 238, 255, 0.84)');
          grad.addColorStop(1, 'rgba(176, 214, 246, 0.74)');
        } else {
          // Light Mode: soft pale blue-gray ambient shadow + fluffy white-to-frost gradient
          ctx.shadowColor = 'rgba(100, 134, 168, 0.26)';
          ctx.shadowBlur = 8;
          ctx.shadowOffsetX = 0;
          ctx.shadowOffsetY = -2;
          grad.addColorStop(0, 'rgba(255, 255, 255, 0.98)');
          grad.addColorStop(0.45, 'rgba(240, 247, 254, 0.95)');
          grad.addColorStop(1, 'rgba(214, 229, 244, 0.92)');
        }
        ctx.fillStyle = grad;
        ctx.fill();
        ctx.restore();

        // Soft upper snow sheen highlight for fluffy depth
        ctx.save();
        ctx.beginPath();
        traceTopContour();
        ctx.strokeStyle = isDark
          ? 'rgba(255, 255, 255, 0.65)'
          : 'rgba(255, 255, 255, 0.92)';
        ctx.lineWidth = 1.6;
        ctx.stroke();

        ctx.beginPath();
        traceTopContour();
        ctx.strokeStyle = isDark
          ? 'rgba(186, 230, 253, 0.35)'
          : 'rgba(148, 178, 206, 0.38)';
        ctx.lineWidth = 0.85;
        ctx.stroke();
        ctx.restore();
      }

      if (st.elapsed - st.lastAttrSync >= 0.6 || st.lastAttrSync === 0) {
        st.lastAttrSync = st.elapsed;
        canvas.dataset.snowMaxHeight = maxPile.toFixed(2);
        canvas.dataset.snowLandings = String(st.landings);
        canvas.dataset.snowTheme = isDark ? 'dark' : 'light';
        canvas.dataset.snowCrystals = String(crystalCount);
      }
    };

    const stopLoop = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastTs = null;
    };

    const tick = (ts) => {
      if (document.visibilityState !== 'visible') {
        stopLoop();
        return;
      }
      if (motionQuery?.matches) {
        stopLoop();
        drawFrame(true);
        return;
      }

      if (lastTs === null) lastTs = ts;
      const dt = Math.min(0.1, Math.max(0, (ts - lastTs) / 1000));
      lastTs = ts;

      const st = stateRef.current;
      st.elapsed += dt;
      const { width, height, flakes, pile, numBins } = st;

      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        f.y += f.vy * dt;
        f.x += (f.vx + Math.sin(st.elapsed * f.swayFreq + f.phase) * f.swayAmp) * dt;
        if (f.isCrystal) {
          f.angle += f.rotSpeed * dt;
        }

        if (f.x > width + 8) f.x = -6;
        if (f.x < -8) f.x = width + 6;

        const binIdx = Math.max(0, Math.min(numBins - 1, Math.floor(f.x / BIN_WIDTH)));
        const surfaceY = height - (pile[binIdx] || 0);
        const hitRadius = f.isCrystal ? f.crystalRadius * 0.65 : f.radius;
        if (f.y + hitRadius >= surfaceY) {
          depositSnowAt(f.x, f.depth);
          flakes[i] = createFlake(width, height, f.isCrystal);
        }
      }

      drawFrame(false);
      rafId = requestAnimationFrame(tick);
    };

    const syncRunningState = () => {
      if (document.visibilityState !== 'visible') {
        stopLoop();
        return;
      }
      if (motionQuery?.matches) {
        stopLoop();
        drawFrame(true);
        return;
      }
      if (rafId === null) {
        lastTs = null;
        rafId = requestAnimationFrame(tick);
      }
    };

    resizeCanvas();
    drawFrame(Boolean(motionQuery?.matches));
    syncRunningState();

    const handleVisibility = () => syncRunningState();
    const handleRedraw = () => drawFrame(Boolean(motionQuery?.matches));
    const handleResize = () => {
      resizeCanvas();
      drawFrame(Boolean(motionQuery?.matches));
    };
    const handleMotionChange = () => syncRunningState();

    window.addEventListener('resize', handleResize);
    window.addEventListener('festive-snow-theme-sync', handleRedraw);
    document.addEventListener('visibilitychange', handleVisibility);
    if (motionQuery?.addEventListener) {
      motionQuery.addEventListener('change', handleMotionChange);
    }

    return () => {
      stopLoop();
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('festive-snow-theme-sync', handleRedraw);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (motionQuery?.removeEventListener) {
        motionQuery.removeEventListener('change', handleMotionChange);
      }
    };
  }, []);

  useEffect(() => {
    window.dispatchEvent(new Event('festive-snow-theme-sync'));
  }, [theme]);

  return (
    <canvas
      ref={canvasRef}
      className="festive-snow-canvas festive-snow-canvas--visible"
      data-testid="pos-dashboard-festive-snow"
      data-snow-visible="true"
      aria-hidden="true"
    />
  );
}
