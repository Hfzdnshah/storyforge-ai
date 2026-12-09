import { createCanvas, type Canvas } from "@napi-rs/canvas";
import type { StyleRenderer, Ctx } from "./types.js";
import { rng, clamp, lerp, easeInOut, easeOut } from "./common.js";

// SF03 Circuit Chalk: dark chalkboard, mint diagrams, animated draw-on paths, arrows, label callouts.
const W = 1080, H = 1920;
const MINT = "#7ff0c8", CHALK = "#e9f4ee", YEL = "#ffe08a", CORAL = "#ff8f80";
const hash = (n: number) => { const s = Math.sin(n * 91.7 + 17.3) * 43758.5453; return s - Math.floor(s); };
type P = [number, number];

let boardTex: Canvas | null = null;
function board(c: Ctx) {
  if (!boardTex) {
    const t = createCanvas(540, 960), g = t.getContext("2d"), r = rng(303);
    const bg = g.createLinearGradient(0, 0, 0, 960); bg.addColorStop(0, "#1c3236"); bg.addColorStop(1, "#112023"); g.fillStyle = bg; g.fillRect(0, 0, 540, 960);
    for (let i = 0; i < 70; i++) { const x = r() * 540, y = r() * 960, rad = 30 + r() * 110, gr = g.createRadialGradient(x, y, 0, x, y, rad); gr.addColorStop(0, `rgba(220,240,235,${0.025 + r() * 0.03})`); gr.addColorStop(1, "rgba(220,240,235,0)"); g.fillStyle = gr; g.fillRect(x - rad, y - rad, rad * 2, rad * 2); }
    g.fillStyle = "rgba(233,244,238,0.05)"; for (let i = 0; i < 900; i++) g.fillRect(r() * 540, r() * 960, 1 + r() * 2, 1);
    boardTex = t;
  }
  c.drawImage(boardTex as any, 0, 0, W, H);
  c.strokeStyle = "rgba(127,240,200,0.06)"; c.lineWidth = 2; c.beginPath(); for (let x = 60; x < W; x += 120) { c.moveTo(x, 0); c.lineTo(x, H); } for (let y = 60; y < H; y += 120) { c.moveTo(0, y); c.lineTo(W, y); } c.stroke();
}
/** wobbly chalk polyline drawn up to progress p (0..1) */
function chalk(c: Ctx, pts: P[], p: number, color = MINT, w = 9, seed = 0, dash = false, arrow = false) {
  if (p <= 0 || pts.length < 2) return;
  const seg: P[] = [pts[0]]; const lens: number[] = [0]; let tot = 0;
  for (let i = 1; i < pts.length; i++) { tot += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); lens.push(tot); }
  const target = tot * clamp(p); const out: P[] = [];
  for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], b = pts[i], L = lens[i] - lens[i - 1], n = Math.max(1, Math.ceil(L / 26)); for (let k = (i === 1 ? 0 : 1); k <= n; k++) { const d = lens[i - 1] + L * k / n; if (d > target) { const f = (target - lens[i - 1]) / L; out.push([lerp(a[0], b[0], f), lerp(a[1], b[1], f)]); i = pts.length; break; } out.push([lerp(a[0], b[0], k / n), lerp(a[1], b[1], k / n)]); } }
  c.save(); c.lineCap = "round"; c.lineJoin = "round"; if (dash) c.setLineDash([26, 22]);
  for (let pass = 0; pass < 2; pass++) { c.strokeStyle = color; c.globalAlpha = pass ? 0.45 : 0.92; c.lineWidth = pass ? w * 0.55 : w; c.beginPath();
    out.forEach((q, i) => { const x = q[0] + (hash(i * 3.1 + seed + pass * 9) - 0.5) * 3.5, y = q[1] + (hash(i * 5.7 + seed + pass * 4) - 0.5) * 3.5; if (i) c.lineTo(x, y); else c.moveTo(x, y); }); c.stroke(); }
  if (arrow && p > 0.97 && out.length > 1) { const a = out[out.length - 2], b = out[out.length - 1], an = Math.atan2(b[1] - a[1], b[0] - a[0]); c.setLineDash([]); c.globalAlpha = 0.95; c.lineWidth = w; c.beginPath(); c.moveTo(b[0] - Math.cos(an - 0.5) * 44, b[1] - Math.sin(an - 0.5) * 44); c.lineTo(b[0], b[1]); c.lineTo(b[0] - Math.cos(an + 0.5) * 44, b[1] - Math.sin(an + 0.5) * 44); c.stroke(); }
  c.restore();
}
function ring(c: Ctx, x: number, y: number, r: number, p: number, color = MINT, w = 9, fill = 0) {
  if (p <= 0) return; c.save(); c.lineCap = "round"; c.strokeStyle = color; c.lineWidth = w; c.globalAlpha = 0.92;
  if (fill > 0) { c.fillStyle = color; c.globalAlpha = 0.25 * fill; c.beginPath(); c.arc(x, y, r, 0, 6.2832); c.fill(); c.globalAlpha = 0.92; }
  c.beginPath(); c.arc(x, y, r + hash(x) * 2, -1.2, -1.2 + 6.2832 * Math.min(0.9995, clamp(p))); c.stroke(); c.restore();
}
function rbox(c: Ctx, x: number, y: number, w: number, h: number, p: number, color = MINT, lw = 8) {
  chalk(c, [[x - w / 2, y - h / 2], [x + w / 2, y - h / 2], [x + w / 2, y + h / 2], [x - w / 2, y + h / 2], [x - w / 2, y - h / 2]], p, color, lw, x + y);
}
function label(c: Ctx, text: string, x: number, y: number, size: number, color = CHALK, a = 1, align: CanvasTextAlign = "center") {
  if (a <= 0) return; c.save(); c.globalAlpha = clamp(a) * 0.95; c.fillStyle = color; c.font = `800 ${size}px Inter`; c.textAlign = align; c.textBaseline = "middle"; c.fillText(text, x, y); c.restore();
}
function callout(c: Ctx, text: string, bx: number, by: number, tx: number, ty: number, p: number, color = YEL) {
  if (p <= 0) return; chalk(c, [[tx, ty], [bx, by]], clamp(p * 1.6), color, 5, bx);
  c.save(); c.font = "800 44px Inter"; const w = c.measureText(text).width + 56; c.restore();
  const q = clamp((p - 0.4) * 2); if (q <= 0) return; c.save(); c.globalAlpha = q; c.fillStyle = "rgba(255,224,138,0.12)"; c.beginPath(); c.roundRect(bx - w / 2, by - 40, w, 80, 14); c.fill(); c.restore();
  label(c, text, bx, by + 2, 44, color, q);
}
function stick(c: Ctx, x: number, y: number, s: number, ph: number, color = CHALK) { // chalk runner, feet at y
  c.save(); c.translate(x, y); c.scale(s, s); c.strokeStyle = color; c.lineWidth = 11; c.lineCap = "round"; c.lineJoin = "round"; c.globalAlpha = 0.95;
  const sw = Math.sin(ph), cw = Math.cos(ph), hip: P = [0, -90], sh: P = [8, -165];
  c.beginPath(); c.moveTo(hip[0], hip[1]); c.lineTo(sh[0], sh[1]); // torso
  for (const k of [1, -1]) { const th = sw * k * 0.9; const kn: P = [hip[0] + Math.sin(th) * 48, hip[1] + Math.cos(th) * 48]; c.moveTo(hip[0], hip[1]); c.lineTo(kn[0], kn[1]); c.lineTo(kn[0] + Math.sin(th - 0.9 - 0.5 * k * cw) * 48, kn[1] + Math.cos(th - 0.9 - 0.5 * k * cw) * 48);
    const a = -sw * k * 0.9, el: P = [sh[0] + Math.sin(a) * 36, sh[1] + 6 + Math.cos(a) * 36]; c.moveTo(sh[0], sh[1] + 6); c.lineTo(el[0], el[1]); c.lineTo(el[0] + Math.sin(a - 1.1) * 36, el[1] + Math.cos(a - 1.1) * 36); }
  c.stroke(); c.beginPath(); c.arc(14, -196, 26, 0, 6.2832); c.stroke(); c.restore();
}
function sparkle(c: Ctx, x: number, y: number, r: number, color = YEL) { c.save(); c.strokeStyle = color; c.lineWidth = 6; c.lineCap = "round"; c.beginPath(); c.moveTo(x - r, y); c.lineTo(x + r, y); c.moveTo(x, y - r); c.lineTo(x, y + r); c.moveTo(x - r * 0.6, y - r * 0.6); c.lineTo(x + r * 0.6, y + r * 0.6); c.moveTo(x - r * 0.6, y + r * 0.6); c.lineTo(x + r * 0.6, y - r * 0.6); c.stroke(); c.restore(); }
function traces(c: Ctx, seed: number, f: number) { // faint background circuit traces, animated pulse dots
  const r = rng(seed); c.save(); c.strokeStyle = "rgba(127,240,200,0.10)"; c.lineWidth = 4; c.fillStyle = "rgba(127,240,200,0.18)";
  for (let i = 0; i < 7; i++) { const x0 = 40 + r() * 1000, y0 = 260 + r() * 1000, l1 = 100 + r() * 220, l2 = 80 + r() * 200, dir = r() > 0.5 ? 1 : -1;
    c.beginPath(); c.moveTo(x0, y0); c.lineTo(x0 + l1 * dir, y0); c.lineTo(x0 + l1 * dir, y0 + l2); c.stroke(); c.beginPath(); c.arc(x0 + l1 * dir, y0 + l2, 9, 0, 6.2832); c.fill();
    const t = ((f * 0.012 + i * 0.3) % 1) * (l1 + l2); const px = t < l1 ? x0 + t * dir : x0 + l1 * dir, py = t < l1 ? y0 : y0 + t - l1; c.beginPath(); c.arc(px, py, 6, 0, 6.2832); c.fill(); }
  c.restore();
}

function motif(c: Ctx, m: string, f: number, dur: number, seed: number, u: number) {
  board(c); traces(c, seed, f);
  const k = (a: number, b: number) => clamp((u - a) / (b - a));
  switch (m) {
    case "run": { // route drawn on, runner races along it
      const route: P[] = [[170, 1120], [380, 1120], [380, 900], [760, 900], [760, 680], [910, 680], [910, 440]];
      const p = easeInOut(k(0, 0.75)); chalk(c, route, p, MINT, 12, seed, false, true);
      ring(c, 170, 1120, 40, k(0, 0.12), CHALK, 8); ring(c, 910, 360, 56, k(0.7, 0.95), YEL, 9, 1); label(c, "GO", 170, 1200, 40, CHALK, k(0.05, 0.2)); label(c, "EXIT", 910, 270, 38, YEL, k(0.8, 1));
      // runner position along route
      let tot = 0; const L: number[] = [0]; for (let i = 1; i < route.length; i++) { tot += Math.hypot(route[i][0] - route[i - 1][0], route[i][1] - route[i - 1][1]); L.push(tot); }
      const d = tot * p; let i = 1; while (i < route.length - 1 && L[i] < d) i++; const fr = clamp((d - L[i - 1]) / (L[i] - L[i - 1])); const rx = lerp(route[i - 1][0], route[i][0], fr), ry = lerp(route[i - 1][1], route[i][1], fr);
      stick(c, rx, ry + 10, 0.9, f * 0.7, CHALK); for (let q = 1; q < 5; q++) chalk(c, [[rx - 90 - q * 14, ry - 60 - q * 24], [rx - 150 - q * 22, ry - 60 - q * 24]], 1, "rgba(233,244,238,0.35)", 5, q); // speed lines
      const cx = 200, cy = 700; ring(c, cx, cy, 70, k(0.05, 0.3), YEL, 8); chalk(c, [[cx, cy], [cx + Math.sin(u * 20) * 44, cy - Math.cos(u * 20) * 44]], k(0.15, 0.3), YEL, 8, 7); callout(c, "TIME", 330, 540, cx + 40, cy - 50, k(0.25, 0.5)); break; }
    case "discover": { // chip drawn, magnifier finds the odd signal
      rbox(c, 540, 820, 520, 520, easeOut(k(0, 0.35)), MINT, 11);
      for (let i = 0; i < 5; i++) for (const [dx, dy, ex, ey] of [[-1, 0, -1, 0], [1, 0, 1, 0], [0, -1, 0, -1], [0, 1, 0, 1]] as number[][]) { const o = -200 + i * 100, px = 540 + (dx ? dx * 260 : o), py = 820 + (dy ? dy * 260 : o); chalk(c, [[px, py], [px + ex * 70, py + ey * 70]], k(0.2 + i * 0.05, 0.4 + i * 0.05), MINT, 8, i * 11 + dx + dy * 2); }
      chalk(c, [[360, 700], [540, 700], [540, 900], [700, 900]], k(0.3, 0.6), MINT, 7, 5); ring(c, 700, 900, 22, k(0.5, 0.65), MINT, 7); ring(c, 360, 700, 22, k(0.3, 0.4), MINT, 7);
      const pu = 1 + 0.12 * Math.sin(f * 0.35); ring(c, 540, 700, 30 * pu, k(0.5, 0.65), CORAL, 9, 1); label(c, "?", 540, 702, 44, CORAL, k(0.55, 0.7));
      const mp = easeInOut(k(0.15, 0.6)), lx = lerp(250, 540, mp), ly = lerp(1180, 700, mp); ring(c, lx, ly, 120, 1, YEL, 10); chalk(c, [[lx + 85, ly + 85], [lx + 170, ly + 170]], 1, YEL, 16, 3);
      callout(c, "NEW SIGNAL", 560, 410, 545, 670, k(0.65, 0.95)); if (u > 0.75) { sparkle(c, 700, 560, 22 * easeOut(k(0.75, 0.9))); sparkle(c, 380, 560, 14 * easeOut(k(0.8, 0.95))); } break; }
    case "dilemma": { // fork: one source, two arrows, two boxes
      ring(c, 540, 1130, 52, k(0, 0.15), CHALK, 9, 1); label(c, "YOU", 540, 1130, 34, CHALK, k(0.1, 0.2));
      chalk(c, [[540, 1070], [540, 920], [250, 900], [250, 760]], k(0.1, 0.45), MINT, 11, seed, false, true); chalk(c, [[540, 1070], [540, 920], [830, 900], [830, 760]], k(0.15, 0.5), MINT, 11, seed + 3, false, true);
      const wob = Math.sin(f * 0.2) * 0.03; c.save(); c.translate(250, 580); c.rotate(wob); rbox(c, 0, 0, 340, 320, k(0.4, 0.65), CORAL, 10); label(c, "A", 0, -10, 130, CORAL, k(0.6, 0.75)); c.restore();
      c.save(); c.translate(830, 580); c.rotate(-wob); rbox(c, 0, 0, 340, 320, k(0.45, 0.7), MINT, 10); label(c, "B", 0, -10, 130, MINT, k(0.65, 0.8)); c.restore();
      callout(c, "RISK", 250, 380, 250, 430, k(0.7, 0.9), CORAL); callout(c, "TRUTH", 830, 380, 830, 430, k(0.75, 0.95), MINT);
      label(c, "?", 540, 740 + Math.sin(f * 0.15) * 10, 160, YEL, k(0.55, 0.7)); break; }
    case "choice": { // B is committed: bold path + check, A is struck out
      const t = easeInOut(k(0, 0.5));
      ring(c, 540, 1130, 52, 1, CHALK, 9, 1); chalk(c, [[540, 1070], [540, 920], [250, 900], [250, 760]], 1, `rgba(255,143,128,${0.8 - 0.55 * t})`, 9, seed, true);
      chalk(c, [[540, 1070], [540, 920], [830, 900], [830, 760]], 1, MINT, 11 + 10 * t, seed + 3, false, true);
      c.save(); c.globalAlpha = 1 - 0.65 * t; rbox(c, 250, 580, 340, 320, 1, CORAL, 10); label(c, "A", 250, 570, 130, CORAL, 1); c.restore();
      c.save(); c.translate(830, 580); c.scale(1 + 0.12 * t, 1 + 0.12 * t); rbox(c, 0, 0, 340, 320, 1, MINT, 12); label(c, "B", 0, -10, 130, MINT, 1); c.restore();
      chalk(c, [[130, 460], [370, 700]], k(0.3, 0.5), CORAL, 11, 1); chalk(c, [[370, 460], [130, 700]], k(0.45, 0.6), CORAL, 11, 2);
      chalk(c, [[740, 380], [800, 440], [920, 310]], easeOut(k(0.55, 0.8)), YEL, 16, 4); ring(c, 830, 380, 110, k(0.6, 0.9), YEL, 8); callout(c, "DECIDED", 730, 1010, 800, 930, k(0.8, 1)); break; }
    default: { // resolve: closed loop lights up node by node, sparkle burst
      const cx = 540, cy = 860, loop: P[] = [[cx - 320, cy - 220], [cx + 320, cy - 220], [cx + 320, cy + 220], [cx - 320, cy + 220], [cx - 320, cy - 220]];
      chalk(c, loop, easeInOut(k(0, 0.55)), MINT, 12, seed, false, false);
      const nodes: P[] = [[cx - 320, cy - 220], [cx + 320, cy - 220], [cx + 320, cy + 220], [cx - 320, cy + 220]];
      nodes.forEach(([x, y], i) => { const on = k(0.15 + i * 0.14, 0.3 + i * 0.14); ring(c, x, y, 40, on, i === 3 ? YEL : MINT, 9, on > 0.99 ? 1 : 0); });
      const pa = k(0.6, 0.85); ring(c, cx, cy, 130, pa, YEL, 12, 1); chalk(c, [[cx - 60, cy], [cx - 15, cy + 50], [cx + 70, cy - 50]], easeOut(k(0.7, 0.9)), YEL, 18, 6);
      callout(c, "SOLVED", cx, cy - 330, cx, cy - 225, k(0.8, 1)); if (u > 0.8) { const s = easeOut(k(0.8, 1)); [[200, 560], [880, 560], [200, 1160], [880, 1160], [540, 1130]].forEach(([x, y], i) => sparkle(c, x, y, (18 + (i % 3) * 8) * s)); } }
  }
}

export const sf03: StyleRenderer = {
  key: "sf03-circuit-chalk", version: 1,
  drawScene(c, style, scene, lf) {
    const dur = Math.max(2, scene.endFrame - scene.startFrame), u = lf / Math.max(1, dur - 1);
    c.save(); const z = 1 + 0.03 * easeInOut(u); c.translate(W / 2, H / 2); c.scale(z, z); c.translate(-W / 2, -H / 2);
    motif(c, scene.motif, lf, dur, scene.seed, Math.min(1, u * 1.15)); c.restore();
    const g = c.createRadialGradient(W / 2, H / 2, 550, W / 2, H / 2, 1250); g.addColorStop(0, "rgba(5,14,16,0)"); g.addColorStop(1, "rgba(5,14,16,0.55)"); c.fillStyle = g; c.fillRect(0, 0, W, H);
    // chalk-wipe in: board edge sweeps left to right
    const tf = style.motion.transitionFrames; if (lf < tf) { const x = W * (lf / tf); c.fillStyle = "rgba(17,32,35,0.96)"; c.fillRect(x, 0, W - x, H); }
    const out = dur - 1 - lf; if (out < tf) { c.fillStyle = `rgba(17,32,35,${1 - out / tf})`; c.fillRect(0, 0, W, H); }
  },
};
