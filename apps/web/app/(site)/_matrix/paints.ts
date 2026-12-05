import { LED, bez, dot, ease, mono, text } from "./dots";
import type { Paint } from "./dots";

/*
 * What each display shows. Coordinates are in dots; `t` is ms since the
 * display powered on. Dim colours (alpha under ~0.5) render as unlit-blue
 * "dim" LEDs, full colours as lit ones.
 */

const DIM = "rgba(61,102,245,0.42)";
const DIM_WHITE = "rgba(237,237,239,0.4)";

type P = [number, number];

/* ── the routing mark, live ─────────────────────────────────────────────── */

export const ROUTE_CYCLE = 2600;

/** Which branch the pulse takes, and the provider each end shows, at `now`. */
export const routeState = (names: string[], now: number) => {
  const n = Math.floor(now / ROUTE_CYCLE);
  const u = (now % ROUTE_CYCLE) / ROUTE_CYCLE;
  const pick = n % 3;
  const ends = [0, 1, 2].map((k) => {
    const turns = Math.floor((n - k) / 3) + 1;
    return names[
      (((k + 3 * turns) % names.length) + names.length) % names.length
    ];
  });
  return { ends, n, pick, u };
};

/** Geometry shared with the DOM labels, as fractions of the display. */
export const ROUTE_GEO = { ends: [0.2, 0.5, 0.8], ex: 0.5, jx: 0.27, sx: 0.1 };

export const routeMark =
  (names: string[]): Paint =>
  ({ ctx, cols: C, rows: R }) => {
    const { pick, u } = routeState(names, performance.now());
    const src: P = [C * ROUTE_GEO.sx, R / 2];
    const jx = C * ROUTE_GEO.jx;
    const ex = C * ROUTE_GEO.ex;
    const ends = ROUTE_GEO.ends.map((f) => R * f);
    const branch = (k: number) =>
      [
        [jx, R / 2],
        [jx + (ex - jx) * 0.55, R / 2],
        [jx + (ex - jx) * 0.45, ends[k]],
        [ex, ends[k]],
      ] as [P, P, P, P];

    ctx.lineCap = "round";
    ctx.lineWidth = Math.max(1, R * 0.03);
    ctx.strokeStyle = DIM;
    ctx.beginPath();
    ctx.moveTo(src[0], src[1]);
    ctx.lineTo(jx, R / 2);
    for (let k = 0; k < 3; k += 1) {
      const [a, b, c, d] = branch(k);
      ctx.moveTo(a[0], a[1]);
      ctx.bezierCurveTo(b[0], b[1], c[0], c[1], d[0], d[1]);
    }
    ctx.stroke();

    dot(ctx, src[0], src[1], Math.min(R * 0.05, C * 0.04), LED.blue);

    const at = (p: number): P => {
      if (p < 0.4) {
        const k = p / 0.4;
        return [src[0] + (jx - src[0]) * k, R / 2];
      }
      return bez((p - 0.4) / 0.6, ...branch(pick));
    };
    const head = Math.min(1, ease(u / 0.72));
    if (u < 0.86) {
      for (let i = 12; i >= 0; i -= 1) {
        const p = head - i * 0.022;
        if (p < 0) {
          continue;
        }
        const [x, y] = at(p);
        dot(
          ctx,
          x,
          y,
          i === 0 ? 1.8 : 1.2,
          i === 0 ? LED.white : `rgba(141,168,255,${0.9 - i * 0.06})`
        );
      }
    }
    for (let k = 0; k < 3; k += 1) {
      dot(
        ctx,
        ex,
        ends[k],
        Math.max(1.6, R * 0.025),
        k === pick && u > 0.68 ? LED.white : DIM
      );
    }
  };

/* ── scrolling LED sign ─────────────────────────────────────────────────── */

export const marquee =
  (msg: string, color: string = LED.blue): Paint =>
  ({ ctx, cols: C, rows: R, t }) => {
    // Reduced motion passes t < 0: show the whole message, still and centred.
    if (t < 0) {
      ctx.font = `700 10px ${mono()}`;
      const fit = Math.floor((10 * C * 0.9) / ctx.measureText(msg).width);
      const size = Math.max(6, Math.min(Math.floor(R * 0.7), fit));
      text(ctx, msg, C / 2, R / 2 + 0.5, size, color, "center");
      return;
    }
    const size = Math.max(8, Math.min(Math.floor(R * 0.7), Math.floor(C / 9)));
    ctx.font = `700 ${size}px ${mono()}`;
    const unit = `${msg}  ·  `;
    const w = ctx.measureText(unit).width;
    const off = (t * 0.012) % w;
    for (let x = -off; x < C + w; x += w) {
      text(ctx, msg, Math.round(x), R / 2 + 0.5, size, color);
      text(
        ctx,
        "·",
        Math.round(x + ctx.measureText(`${msg}  `).width),
        R / 2 + 0.5,
        size,
        DIM
      );
    }
  };

/* ── small displays for the capability cells ───────────────────────────── */

export const transfer: Paint = ({ ctx, cols: C, rows: R, t }) => {
  const s = Math.round(R * 0.42);
  const ay = Math.round(R / 2 - s / 2);
  const ax = Math.round(C * 0.1);
  const bx = Math.round(C * 0.9 - s);
  ctx.lineWidth = 1;
  ctx.strokeStyle = DIM_WHITE;
  ctx.strokeRect(ax + 0.5, ay + 0.5, s, s);
  ctx.strokeStyle = LED.blue;
  ctx.strokeRect(bx + 0.5, ay + 0.5, s, s);
  ctx.fillStyle = DIM;
  for (let x = ax + s + 3; x < bx - 2; x += 3) {
    ctx.fillRect(x, Math.round(R / 2), 1, 1);
  }
  for (let k = 0; k < 4; k += 1) {
    const p = ((t / 1600 + k / 4) % 1) * 1;
    const x = ax + s + 2 + (bx - ax - s - 4) * p;
    dot(ctx, x, R / 2 + 0.5, 1.2, LED.white);
  }
  const fill = (t / 1600) % 1;
  ctx.fillStyle = LED.bright;
  ctx.fillRect(
    bx + 2,
    Math.round(ay + s - 2 - (s - 4) * fill),
    s - 3,
    Math.round((s - 4) * fill)
  );
};

export const lifecycle =
  (states: number): Paint =>
  ({ ctx, cols: C, rows: R, t }) => {
    const y = Math.round(R * 0.42);
    const x0 = C * 0.1;
    const x1 = C * 0.9;
    const step = (x1 - x0) / (states - 1);
    const at = (t / 1100) % (states + 1.5);
    ctx.fillStyle = DIM;
    for (let x = Math.round(x0); x <= x1; x += 2) {
      ctx.fillRect(x, y, 1, 1);
    }
    for (let i = 0; i < states; i += 1) {
      const lit = at >= i;
      const cur = Math.floor(at) === i;
      dot(
        ctx,
        x0 + i * step,
        y + 0.5,
        cur ? R * 0.07 : R * 0.05,
        cur ? LED.white : lit ? LED.blue : DIM
      );
    }
  };

/* ── cloud: many keys in, one key out ──────────────────────────────────── */

const key = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  s: number,
  color: string
) => {
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(1, s * 0.45);
  ctx.beginPath();
  ctx.arc(x, y, s, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillRect(x + s, y - s * 0.25, s * 3.2, s * 0.5);
  ctx.fillRect(x + s * 3.4, y, s * 0.5, s * 0.9);
  ctx.fillRect(x + s * 2.5, y, s * 0.5, s * 0.7);
};

export const keyring: Paint = ({ ctx, cols: C, rows: R, t }) => {
  const CYCLE = 6400;
  const u = (t % CYCLE) / CYCLE;
  // Narrow displays move the vault left so the routes keep room to fan out.
  const narrow = C / R < 1.8;
  const vx = C * (narrow ? 0.3 : 0.46);
  const vy = R / 2;
  const vs = Math.min(R * 0.28, C * 0.2);
  const ks = Math.max(1.6, Math.min(R * 0.035, C * 0.02));
  const rowsY = [0.16, 0.3, 0.44, 0.58, 0.72, 0.86].map((f) => R * f);

  // Provider keys drift in and disappear into the vault.
  rowsY.forEach((ky, i) => {
    const p = ease((u - i * 0.03) / 0.3);
    if (p >= 1) {
      return;
    }
    const x = C * 0.06 + (vx - vs / 2 - C * 0.06) * p;
    const y = ky + (vy - ky) * p;
    key(ctx, x, y, ks, p > 0.85 ? DIM : LED.bright);
  });

  // The vault: a square that locks.
  const lock = ease((u - 0.3) / 0.15);
  ctx.lineWidth = 1;
  ctx.strokeStyle = lock > 0 ? LED.blue : DIM;
  ctx.strokeRect(
    Math.round(vx - vs / 2) + 0.5,
    Math.round(vy - vs / 2) + 0.5,
    Math.round(vs),
    Math.round(vs)
  );
  ctx.fillStyle = lock > 0.5 ? LED.blue : DIM;
  const bars = Math.round(4 * lock);
  for (let b = 0; b < bars; b += 1) {
    ctx.fillRect(
      Math.round(vx - vs / 2 + 2),
      Math.round(vy - vs / 2 + 3 + (b * (vs - 4)) / 4),
      Math.round(vs - 3),
      1
    );
  }

  // One key out, then three routes.
  const out = ease((u - 0.48) / 0.12);
  if (out > 0) {
    const kx = vx + vs / 2 + 2 + C * (narrow ? 0.06 : 0.12) * out;
    key(ctx, kx, vy, ks * 1.5, LED.white);
    const sx = kx + ks * 6;
    const ex = C * 0.92;
    const ends = [R * 0.22, R * 0.5, R * 0.78];
    const grow = ease((u - 0.6) / 0.14);
    ctx.strokeStyle = DIM;
    ctx.lineWidth = 1;
    ends.forEach((ey) => {
      ctx.beginPath();
      ctx.moveTo(sx, vy);
      const mx = sx + (ex - sx) * grow;
      ctx.bezierCurveTo(
        sx + (mx - sx) * 0.5,
        vy,
        sx + (mx - sx) * 0.5,
        vy + (ey - vy) * grow,
        mx,
        vy + (ey - vy) * grow
      );
      ctx.stroke();
    });
    if (grow >= 1) {
      ends.forEach((ey, k) => {
        const p = (t / 900 + k * 0.33) % 1;
        const [x, y] = bez(
          p,
          [sx, vy],
          [sx + (ex - sx) * 0.5, vy],
          [sx + (ex - sx) * 0.5, ey],
          [ex, ey]
        );
        dot(ctx, x, y, 1.3, LED.white);
        dot(ctx, ex, ey, R * 0.04, LED.blue);
      });
    }
  }
};
