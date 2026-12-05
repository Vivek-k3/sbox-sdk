"use client";

import { useReducedMotion } from "motion/react";
import { useEffect, useRef } from "react";

/*
 * The one graphic primitive of the site: an LED dot matrix. A paint function
 * draws onto a tiny canvas where one pixel is one dot; the matrix shows it as
 * lit cobalt (or white, amber, red) dots over a field of unlit ones. Colours
 * come from whatever the paint function uses. On first view the display
 * powers on, dot by dot.
 */

export const LED = {
  amber: "#f5a524",
  blue: "#3d66f5",
  bright: "#8da8ff",
  red: "#f87171",
  white: "#ededef",
} as const;

export interface Pen {
  ctx: CanvasRenderingContext2D;
  cols: number;
  rows: number;
  /** Milliseconds since the display first came into view. */
  t: number;
}

export type Paint = (pen: Pen) => void;

const hash = (i: number) => {
  let x = i ^ 61 ^ (i >>> 16);
  x = (x + (x << 3)) | 0;
  x ^= x >>> 4;
  x = Math.imul(x, 0x27_d4_eb_2d);
  x ^= x >>> 15;
  return (x >>> 0) / 4_294_967_295;
};

export const DotMatrix = ({
  paint,
  pitch = 8,
  className = "",
  label,
  still = 3000,
  boot = 900,
  twinkle = true,
}: {
  paint: Paint;
  /** Dot spacing in CSS px. */
  pitch?: number;
  className?: string;
  /** Accessible description of what the display shows. */
  label?: string;
  /** The `t` to render for reduced motion. */
  still?: number;
  /** Power-on duration in ms. */
  boot?: number;
  twinkle?: boolean;
}) => {
  const box = useRef<HTMLDivElement>(null);
  const base = useRef<HTMLCanvasElement>(null);
  const live = useRef<HTMLCanvasElement>(null);
  const glow = useRef<HTMLCanvasElement>(null);
  const paintRef = useRef(paint);
  paintRef.current = paint;
  const reduce = useReducedMotion() ?? false;

  useEffect(() => {
    const el = box.current;
    const b = base.current;
    const l = live.current;
    const g = glow.current;
    const bctx = b?.getContext("2d");
    const lctx = l?.getContext("2d");
    const gctx = g?.getContext("2d");
    if (!(el && b && l && g && bctx && lctx && gctx)) {
      return;
    }
    const low = document.createElement("canvas");
    const ctx = low.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      return;
    }
    let w = 0;
    let h = 0;
    let cols = 1;
    let rows = 1;
    let ox = 0;
    let oy = 0;
    let dpr = 1;
    let start = -1;
    let raf = 0;
    let visible = false;

    const resize = () => {
      w = el.clientWidth;
      h = el.clientHeight;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      cols = Math.max(1, Math.floor(w / pitch));
      rows = Math.max(1, Math.floor(h / pitch));
      ox = (w - cols * pitch) / 2 + pitch / 2;
      oy = (h - rows * pitch) / 2 + pitch / 2;
      low.width = cols;
      low.height = rows;
      for (const c of [b, l, g]) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
      }
      bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      bctx.clearRect(0, 0, w, h);
      bctx.fillStyle = "#17171c";
      const r = pitch * 0.3;
      for (let y = 0; y < rows; y += 1) {
        for (let x = 0; x < cols; x += 1) {
          bctx.beginPath();
          bctx.arc(ox + x * pitch, oy + y * pitch, r, 0, Math.PI * 2);
          bctx.fill();
        }
      }
      if (reduce || !visible) {
        frame(performance.now());
      }
    };

    const frame = (now: number) => {
      if (w < 1 || h < 1) {
        return;
      }
      if (start < 0 && visible) {
        start = now;
      }
      const t = reduce ? still : start < 0 ? 0 : now - start;
      const on = reduce ? 1 : Math.min(1, t / boot);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cols, rows);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      paintRef.current({ cols, ctx, rows, t });
      const { data } = ctx.getImageData(0, 0, cols, rows);
      lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      lctx.clearRect(0, 0, w, h);
      const tw = twinkle && !reduce ? Math.floor(now / 140) : -1;
      for (let i = 0, n = cols * rows; i < n; i += 1) {
        const k = i * 4;
        const a = data[k + 3];
        let v = 0;
        let r = 0;
        let gg = 0;
        let bb = 0;
        if (a > 6) {
          const m = Math.max(data[k], data[k + 1], data[k + 2]) || 1;
          v = (m / 255) * (a / 255);
          r = (data[k] * 255) / m;
          gg = (data[k + 1] * 255) / m;
          bb = (data[k + 2] * 255) / m;
        }
        if (tw >= 0 && v < 0.05 && hash(i * 7 + tw) > 0.9985) {
          v = 0.3;
          r = 61;
          gg = 102;
          bb = 245;
        }
        if (on < 1 && hash(i) > on) {
          continue;
        }
        // Two LED levels: dim and lit. Soft edges snap to one or the other.
        if (v < 0.16) {
          continue;
        }
        const lit = v >= 0.5;
        lctx.globalAlpha = lit ? 1 : 0.42;
        lctx.fillStyle = `rgb(${r | 0},${gg | 0},${bb | 0})`;
        lctx.beginPath();
        lctx.arc(
          ox + (i % cols) * pitch,
          oy + Math.floor(i / cols) * pitch,
          pitch * (lit ? 0.36 : 0.32),
          0,
          Math.PI * 2
        );
        lctx.fill();
      }
      lctx.globalAlpha = 1;
      gctx.setTransform(1, 0, 0, 1, 0, 0);
      gctx.clearRect(0, 0, g.width, g.height);
      gctx.drawImage(l, 0, 0);
    };

    const tick = (now: number) => {
      frame(now);
      raf = visible && !reduce ? requestAnimationFrame(tick) : 0;
    };

    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    const io = new IntersectionObserver(
      ([e]) => {
        visible = e.isIntersecting;
        if (visible && !raf) {
          raf = requestAnimationFrame(tick);
        }
      },
      { rootMargin: "80px" }
    );
    io.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
    };
  }, [pitch, reduce, still, boot, twinkle]);

  return (
    <div
      aria-label={label}
      className={`${className.includes("absolute") ? "" : "relative"} overflow-hidden ${className}`}
      ref={box}
      role={label ? "img" : undefined}
    >
      <canvas aria-hidden className="absolute inset-0 size-full" ref={base} />
      <canvas
        aria-hidden
        className="pointer-events-none absolute inset-0 size-full opacity-70 blur-[7px]"
        ref={glow}
      />
      <canvas aria-hidden className="absolute inset-0 size-full" ref={live} />
    </div>
  );
};

/* ── paint helpers (all coordinates in dots) ───────────────────────────── */

let monoFamily = "";
export const mono = () => {
  if (!monoFamily && typeof document !== "undefined") {
    monoFamily =
      getComputedStyle(document.documentElement)
        .getPropertyValue("--font-mono")
        .trim() || "ui-monospace, monospace";
  }
  return monoFamily || "ui-monospace, monospace";
};

export const text = (
  ctx: CanvasRenderingContext2D,
  s: string,
  x: number,
  y: number,
  size: number,
  color: string,
  align: CanvasTextAlign = "left"
) => {
  ctx.font = `700 ${size}px ${mono()}`;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.fillText(s, x, y);
};

const GLYPHS = "abcdefghijklmnopqrstuvwxyz0123456789/-_";

/** `to`, with characters still settling shown as noise while `p` < 1. */
export const scramble = (to: string, p: number, seed: number) => {
  if (p >= 1) {
    return to;
  }
  let out = "";
  for (let i = 0; i < to.length; i += 1) {
    const settled = p * (to.length + 3) > i + 3 * hash(i + seed);
    out += settled
      ? to[i]
      : GLYPHS[
          Math.floor(hash(i * 13 + seed + Math.floor(p * 20)) * GLYPHS.length)
        ];
  }
  return out;
};

export const dot = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string
) => {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
};

/** Cubic bezier point. */
export const bez = (
  t: number,
  p0: [number, number],
  p1: [number, number],
  p2: [number, number],
  p3: [number, number]
): [number, number] => {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return [
    a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
    a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1],
  ];
};

export const ease = (t: number) => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3;
