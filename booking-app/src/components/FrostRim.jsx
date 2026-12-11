import React, { useId } from 'react';

/**
 * Delicate translucent branching frost crystals clinging thinly along top corners
 * and gently fading inward along the top edge.
 * - Purely static (only Header snow animates; safe for prefers-reduced-motion)
 * - Strictly decorative (pointer-events: none; aria-hidden)
 * - Keeps center top area (drag handle, titles, close button, QR) completely clear
 */
export default function FrostRim({ variant = 'card', className = '', testId }) {
  const uid = useId().replace(/:/g, '');
  const leftGradId = `frost-l-${uid}`;
  const rightGradId = `frost-r-${uid}`;
  const edgeGradId = `frost-e-${uid}`;

  const isSheet = variant === 'sheet';
  const height = isSheet ? 22 : 20;

  return (
    <div
      className={`bwork-frost-rim bwork-frost-rim--${variant} ${className}`.trim()}
      data-testid={testId || `frost-rim-${variant}`}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 400 24"
        preserveAspectRatio="none"
        width="100%"
        height={height}
        className="bwork-frost-rim-svg"
      >
        <defs>
          {/* Thin top icy sheen fading softly in center */}
          <linearGradient id={edgeGradId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#BAE6FD" stopOpacity="0.62" />
            <stop offset="22%" stopColor="#E0F2FE" stopOpacity="0.40" />
            <stop offset="50%" stopColor="#F0F9FF" stopOpacity="0.14" />
            <stop offset="78%" stopColor="#E0F2FE" stopOpacity="0.40" />
            <stop offset="100%" stopColor="#BAE6FD" stopOpacity="0.62" />
          </linearGradient>

          {/* Left corner branching crystal fade */}
          <linearGradient id={leftGradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#E0F2FE" stopOpacity="0.92" />
            <stop offset="55%" stopColor="#7DD3FC" stopOpacity="0.58" />
            <stop offset="100%" stopColor="#BAE6FD" stopOpacity="0.06" />
          </linearGradient>

          {/* Right corner branching crystal fade */}
          <linearGradient id={rightGradId} x1="100%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#E0F2FE" stopOpacity="0.92" />
            <stop offset="55%" stopColor="#7DD3FC" stopOpacity="0.58" />
            <stop offset="100%" stopColor="#BAE6FD" stopOpacity="0.06" />
          </linearGradient>
        </defs>

        {/* Whisper-thin frosted snow crust hugging top edge, thicker only near outer corners */}
        <path
          d="M0,0 L400,0 L400,9 C382,10 364,6 344,4 C312,2.2 276,2.8 200,2.2 C124,2.8 88,2.2 56,4 C36,6 18,10 0,9 Z"
          fill={`url(#${edgeGradId})`}
        />

        {/* Left corner translucent branching frost tendrils */}
        <g stroke={`url(#${leftGradId})`} fill="none" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2,2 C18,5 38,8 66,7" strokeWidth="1.35" />
          <path d="M16,4 L26,11 M28,6 L38,14 M42,7 L50,12" strokeWidth="1.05" />
          <path d="M6,2 C12,10 18,16 30,20" strokeWidth="1.25" />
          <path d="M14,10 L8,16 M18,14 L25,14 M22,17 L16,21" strokeWidth="0.95" />
          <path d="M3,6 C7,12 10,17 15,22" strokeWidth="1.0" />
        </g>

        {/* Right corner translucent branching frost tendrils */}
        <g stroke={`url(#${rightGradId})`} fill="none" strokeLinecap="round" strokeLinejoin="round">
          <path d="M398,2 C382,5 362,8 334,7" strokeWidth="1.35" />
          <path d="M384,4 L374,11 M372,6 L362,14 M358,7 L350,12" strokeWidth="1.05" />
          <path d="M394,2 C388,10 382,16 370,20" strokeWidth="1.25" />
          <path d="M386,10 L392,16 M382,14 L375,14 M378,17 L384,21" strokeWidth="0.95" />
          <path d="M397,6 C393,12 390,17 385,22" strokeWidth="1.0" />
        </g>
      </svg>
    </div>
  );
}
