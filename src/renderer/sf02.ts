import { createCanvas, type Canvas } from "@napi-rs/canvas";
import type { StyleRenderer, Ctx } from "./types.js";
import { rng, clamp, lerp, easeInOut, easeOut } from "./common.js";

// SF02 Midnight Dossiers: slate night, amber clues, pinned evidence cards, red string, searchlights, hard suspense cuts.
const W = 1080, H = 1920;
const INK = "#0b101a", AMBER = "#ffb347", PAPER = "#e8dcc0", STRING = "#d9503f";
const hash = (n: number) => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };

let grainTex: Canvas | null = null;
function grain(): Canvas {
  if (grainTex) return grainTex; const g = createCanvas(270, 480), c = g.getContext("2d"), r = rng(1202), id = c.createImageData(270, 480);
  for (let i = 0; i < id.data.length; i += 4) { const v = 110 + Math.floor(r() * 90); id.data[i] = v; id.data[i + 1] = v; id.data[i + 2] = v + 10; id.data[i + 3] = 255; }
  c.putImageData(id, 0, 0); grainTex = g; return g;
}
function night(c: Ctx, top = "#243350", bot = "#0e1522") { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, top); g.addColorStop(1, bot); c.fillStyle = g; c.fillRect(-100, -100, W + 200, H + 200); }
function glow(c: Ctx, x: number, y: number, r: number, color: string, a: number) {
  const g = c.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, color); g.addColorStop(1, "rgba(255,179,71,0)");
  c.save(); c.globalAlpha = clamp(a); c.fillStyle = g; c.fillRect(x - r, y - r, r * 2, r * 2); c.restore();
}
function limb(c: Ctx, pts: [number, number][]) { c.beginPath(); c.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) c.lineTo(pts[i][0], pts[i][1]); c.stroke(); }
/** hooded silhouette, feet at (x,y), amber rim light */
function figure(c: Ctx, x: number, y: number, s: number, ph: number, mode: "run" | "stand" | "hold") {
  for (let pass = 0; pass < 2; pass++) {
    c.save(); c.translate(x + (pass ? 0 : 4 * s), y + (pass ? 0 : -3 * s)); c.scale(s, s); c.lineCap = "round"; c.lineJoin = "round";
    c.strokeStyle = c.fillStyle = pass ? INK : "rgba(255,179,71,0.55)";
    const run = mode === "run", lean = run ? 0.22 : 0.02, bob = run ? Math.abs(Math.sin(ph)) * 10 : Math.sin(ph * 0.3) * 2;
    c.translate(0, -bob); c.rotate(lean);
    const hip: [number, number] = [0, -108], sh: [number, number] = [0, -196];
    for (let k = 0; k < 2; k++) {
      const p = ph + k * Math.PI, th = run ? Math.sin(p) * 0.95 : (k ? 0.12 : -0.1), sk = th - (run ? 0.3 + 0.9 * (0.5 + 0.5 * Math.cos(p)) : 0.02);
      const kn: [number, number] = [hip[0] + Math.sin(th) * 54, hip[1] + Math.cos(th) * 54]; c.lineWidth = 19; limb(c, [hip, kn, [kn[0] + Math.sin(sk) * 54, kn[1] + Math.cos(sk) * 54]]);
      const a = run ? -Math.sin(p) * 0.9 : (mode === "hold" && k ? -1.3 : 0.15 * (k ? 1 : -1)), fa = a + (run ? -0.9 : (mode === "hold" && k ? -0.6 : 0.2));
      const el: [number, number] = [sh[0] + Math.sin(a) * 40, sh[1] + 8 + Math.cos(a) * 40]; c.lineWidth = 14; limb(c, [[sh[0], sh[1] + 8], el, [el[0] + Math.sin(fa) * 40, el[1] + Math.cos(fa) * 40]]);
    }
    c.lineWidth = 34; limb(c, [hip, [0, -186]]);
    c.beginPath(); c.moveTo(-20, -226); c.quadraticCurveTo(0, -262, 22, -222); c.lineTo(18, -196); c.lineTo(-18, -196); c.closePath(); c.fill(); // hood
    c.beginPath(); c.arc(2, -216, 19, 0, 6.2832); c.fill();
    c.restore();
  }
}
function card(c: Ctx, x: number, y: number, w: number, h: number, rot: number, sc: number, label: string, kind: number, hot: number) {
  c.save(); c.translate(x, y); c.rotate(rot); c.scale(sc, sc);
  c.fillStyle = "rgba(0,0,0,0.38)"; c.fillRect(-w / 2 + 10, -h / 2 + 14, w, h);
  c.fillStyle = PAPER; c.fillRect(-w / 2, -h / 2, w, h);
  c.fillStyle = "#1e2a3d"; c.fillRect(-w / 2 + 14, -h / 2 + 14, w - 28, h * 0.58);
  const px = -w / 2 + 14, py = -h / 2 + 14, pw = w - 28, ph = h * 0.58; c.save(); c.beginPath(); c.rect(px, py, pw, ph); c.clip();
  c.fillStyle = "#33445f";
  if (kind === 0) { c.beginPath(); c.arc(0, py + ph * 0.42, pw * 0.2, 0, 6.2832); c.fill(); c.fillRect(-pw * 0.3, py + ph * 0.62, pw * 0.6, ph * 0.5); }
  else if (kind === 1) { c.fillRect(px + pw * 0.12, py + ph * 0.35, pw * 0.2, ph); c.fillRect(px + pw * 0.4, py + ph * 0.15, pw * 0.22, ph); c.fillRect(px + pw * 0.68, py + ph * 0.45, pw * 0.2, ph); }
  else if (kind === 2) { c.strokeStyle = "#33445f"; c.lineWidth = 8; c.beginPath(); c.arc(0, py + ph * 0.5, pw * 0.24, 0, 6.2832); c.moveTo(pw * 0.17, py + ph * 0.67); c.lineTo(pw * 0.34, py + ph * 0.92); c.stroke(); }
  else { c.beginPath(); c.moveTo(-pw * 0.3, py + ph); c.lineTo(0, py + ph * 0.2); c.lineTo(pw * 0.3, py + ph); c.fill(); }
  if (hot > 0.01) { c.globalAlpha = hot * 0.9; c.fillStyle = AMBER; c.beginPath(); c.arc(pw * 0.1, py + ph * 0.45, 28 + hot * 10, 0, 6.2832); c.fill(); c.globalAlpha = 1; }
  c.restore();
  c.fillStyle = "#3b3b3b"; c.font = "800 26px Inter"; c.textAlign = "left"; c.textBaseline = "middle"; c.fillText(label, -w / 2 + 16, h * 0.28);
  c.fillStyle = "rgba(60,60,60,0.55)"; c.fillRect(-w / 2 + 16, h * 0.36, w * 0.7, 9); c.fillRect(-w / 2 + 16, h * 0.42, w * 0.5, 9);
  c.fillStyle = "rgba(255,179,71,0.85)"; c.fillRect(-26, -h / 2 - 12, 52, 24); // tape
  if (hot > 0.01) { c.strokeStyle = AMBER; c.globalAlpha = hot; c.lineWidth = 6; c.strokeRect(-w / 2 - 4, -h / 2 - 4, w + 8, h + 8); c.globalAlpha = 1; }
  c.restore();
}
function thread(c: Ctx, ax: number, ay: number, bx: number, by: number, p: number, sag = 40) {
  if (p <= 0) return; const mx = (ax + bx) / 2, my = (ay + by) / 2 + sag; c.save(); c.strokeStyle = STRING; c.lineWidth = 4; c.lineCap = "round"; c.beginPath(); c.moveTo(ax, ay);
  const n = 14; for (let i = 1; i <= n * p; i++) { const t = i / n, u = 1 - t; c.lineTo(u * u * ax + 2 * u * t * mx + t * t * bx, u * u * ay + 2 * u * t * my + t * t * by); }
  c.stroke(); c.fillStyle = "#b8392b"; c.beginPath(); c.arc(ax, ay, 9, 0, 6.2832); c.fill(); if (p >= 1) { c.beginPath(); c.arc(bx, by, 9, 0, 6.2832); c.fill(); } c.restore();
}
function wall(c: Ctx) { night(c, "#233049", "#121a29"); c.strokeStyle = "rgba(255,255,255,0.035)"; c.lineWidth = 2; c.beginPath(); for (let x = 0; x <= W; x += 90) { c.moveTo(x, 0); c.lineTo(x, H); } for (let y = 0; y <= H; y += 90) { c.moveTo(0, y); c.lineTo(W, y); } c.stroke(); }
function skyline(c: Ctx, base: number, seed: number, scroll: number, col: string, hMin: number, hMax: number, lit: number) {
  const bw = 150, off = ((scroll % bw) + bw) % bw, i0 = Math.floor(scroll / bw);
  for (let i = -1; i < 9; i++) { const id = i0 + i, x = i * bw - off, h = hMin + hash(id * 7.3 + seed) * (hMax - hMin);
    c.fillStyle = col; c.fillRect(x, base - h, bw + 1, h + 400);
    if (lit > 0) { c.fillStyle = `rgba(255,179,71,${lit})`; for (let r = 0; r < 6; r++) for (let q = 0; q < 3; q++) if (hash(id * 31 + r * 5 + q + seed) > 0.62) c.fillRect(x + 18 + q * 44, base - h + 26 + r * 46, 22, 26); } }
}
function rain(c: Ctx, f: number, n: number, seed: number) {
  c.strokeStyle = "rgba(190,210,255,0.22)"; c.lineWidth = 2; c.beginPath();
  for (let i = 0; i < n; i++) { const x = hash(i + seed) * (W + 200) - 100, y = ((hash(i * 3 + seed) * H + f * (38 + hash(i) * 14)) % (H + 100)) - 50; c.moveTo(x, y); c.lineTo(x - 10, y + 42); }
  c.stroke();
}
function beam(c: Ctx, x: number, y: number, ang: number, len: number, wid: number, a: number) {
  c.save(); c.translate(x, y); c.rotate(ang); const g = c.createLinearGradient(0, 0, len, 0); g.addColorStop(0, `rgba(255,226,160,${a})`); g.addColorStop(1, "rgba(255,226,160,0)");
  c.fillStyle = g; c.beginPath(); c.moveTo(0, 0); c.lineTo(len, -wid); c.lineTo(len, wid); c.closePath(); c.fill(); c.restore();
}
const CARDS: [number, number, number, string, number][] = [[270, 470, -0.07, "EXHIBIT A", 0], [790, 440, 0.05, "EXHIBIT B", 1], [540, 800, -0.02, "EXHIBIT C", 2], [280, 1110, 0.06, "EXHIBIT D", 3], [800, 1090, -0.05, "EXHIBIT E", 0]];

function motif(c: Ctx, m: string, f: number, dur: number, seed: number, u: number) {
  switch (m) {
    case "run": { // rooftop chase under a sweeping searchlight, rain
      night(c, "#2b3b5c", "#0d1420"); glow(c, 860, 380, 380, "#c8d6ff", 0.25);
      skyline(c, 1150, seed, f * 2.2, "#18233a", 160, 420, 0.5); skyline(c, 1300, seed + 9, f * 5.5, "#101827", 140, 360, 0.25);
      beam(c, 140, 1500, -1.0 + Math.sin(f * 0.05 + seed) * 0.35, 1500, 150, 0.32);
      c.fillStyle = "#080c14"; c.fillRect(-20, 1400, W + 40, 600); c.fillStyle = "#16213a"; c.fillRect(-20, 1400, W + 40, 8);
      const x = lerp(250, 620, easeOut(u)); figure(c, x, 1400, 1.6, f * 0.62, "run"); rain(c, f, 70, seed); break; }
    case "discover": { // evidence wall: cards drop in, string connects, lens reveals amber clue
      wall(c);
      const link: [number, number][] = [[0, 2], [1, 2], [2, 3], [2, 4]];
      CARDS.forEach(([x, y, r, lab, k], i) => { const t = easeOut(clamp((f - i * 5) / 16)); const hot = i === 2 ? clamp((u - 0.45) * 4) : 0; card(c, x, lerp(y - 700, y, t), 330, 400, r * t, 0.9 + 0.1 * t, lab, k, hot); });
      link.forEach(([a, b], i) => thread(c, CARDS[a][0], CARDS[a][1] - 190, CARDS[b][0], CARDS[b][1] - 190, clamp((u - 0.2 - i * 0.07) * 4), 60));
      const lp = easeInOut(clamp(u * 1.4)); const lx = lerp(160, 540, lp), ly = lerp(1250, 790, lp);
      c.save(); c.strokeStyle = AMBER; c.lineWidth = 12; c.beginPath(); c.arc(lx, ly, 96, 0, 6.2832); c.stroke(); c.lineWidth = 18; c.lineCap = "round"; c.beginPath(); c.moveTo(lx + 68, ly + 68); c.lineTo(lx + 150, ly + 150); c.stroke();
      c.fillStyle = "rgba(255,179,71,0.14)"; c.beginPath(); c.arc(lx, ly, 90, 0, 6.2832); c.fill(); c.restore(); glow(c, lx, ly, 260, "#ffcf8a", 0.3 * clamp((u - 0.4) * 3)); break; }
    case "dilemma": { // two options, spotlight alternates, red thread between
      night(c, "#202c45", "#0b111c"); const s = Math.sin(f * 0.16), l = clamp(0.5 + s * 0.5), rr = 1 - l;
      beam(c, 270, 200, 1.57, 1100, 220, 0.12 + 0.3 * l); beam(c, 810, 200, 1.57, 1100, 220, 0.12 + 0.3 * rr);
      card(c, 285, 800, 380, 500, -0.05, 0.96 + 0.06 * l, "OPTION A", 3, l * 0.8); card(c, 795, 800, 380, 500, 0.05, 0.96 + 0.06 * rr, "OPTION B", 1, rr * 0.8);
      thread(c, 285, 560, 795, 560, 1, 120); c.fillStyle = AMBER; c.font = "900 190px Inter"; c.textAlign = "center"; c.textBaseline = "middle"; c.globalAlpha = 0.6 + 0.4 * Math.sin(f * 0.3); c.fillText("?", 540, 700 + Math.sin(f * 0.12) * 14); c.globalAlpha = 1;
      c.fillStyle = "#080c14"; c.fillRect(-20, 1440, W + 40, 600); figure(c, 540 + Math.sin(f * 0.05) * 30, 1440, 1.2, f * 0.1, "stand"); break; }
    case "choice": { // one card is chosen: other falls away, amber lock-in
      wall(c); const t = easeInOut(clamp(u * 1.5)), st = easeOut(clamp((u - 0.55) * 3.5));
      card(c, lerp(270, -120, t), lerp(800, 1100, t), 420, 520, lerp(-0.05, -0.5, t), 1 - 0.1 * t, "OPTION A", 3, 0);
      card(c, lerp(810, 540, t), lerp(800, 780, t), 420, 520, lerp(0.05, 0, t), 1 + 0.32 * t, "OPTION B", 1, t);
      glow(c, 540, 780, 700 * t, "#ffcf8a", 0.4 * t);
      if (st > 0) { c.save(); c.translate(540, 1240); c.rotate(-0.14); c.scale(1.6 - 0.6 * st, 1.6 - 0.6 * st); c.globalAlpha = st; c.strokeStyle = AMBER; c.fillStyle = AMBER; c.lineWidth = 10; c.strokeRect(-250, -64, 500, 128); c.font = "900 80px Inter"; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText("DECIDED", 0, 4); c.restore(); } break; }
    default: { // resolve: dawn light, cards drop into a dossier folder, stamp closes the case
      const d = easeOut(u); night(c, "#35507a", "#17233a"); glow(c, 540, 700, 1000, "#ffbf6a", 0.25 + 0.4 * d);
      for (let i = 0; i < 3; i++) beam(c, 100 + i * 120, -40, 1.05 - i * 0.18, 1700, 90, 0.1 * d);
      CARDS.forEach(([x, y, r, lab, k], i) => { const t = easeInOut(clamp(u * 1.7 - i * 0.09)); card(c, lerp(x, 540, t), lerp(y, 1020 + 30 * t, t), 340, 400, lerp(r, 0, t), lerp(0.95, 0.82, t), lab, k, 0); });
      const fl = easeInOut(clamp((u - 0.5) * 2.5)); c.save(); c.translate(540, 1000);
      c.fillStyle = "#b9863f"; c.fillRect(-340, -8, 680, 420); c.fillStyle = "#d9a557"; c.fillRect(-340, 70, 680, 342); c.fillStyle = "#c9954a"; c.fillRect(-340, -40, 190, 50);
      c.fillStyle = "rgba(0,0,0,0.18)"; c.fillRect(-340, 70, 680, 8); c.restore();
      const st = easeOut(clamp((u - 0.7) * 4) * fl); if (st > 0) { c.save(); c.translate(540, 1210); c.rotate(-0.12); c.scale(1.5 - 0.5 * st, 1.5 - 0.5 * st); c.globalAlpha = st; c.strokeStyle = STRING; c.fillStyle = STRING; c.lineWidth = 9; c.strokeRect(-230, -60, 460, 120); c.font = "900 76px Inter"; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText("CLOSED", 0, 4); c.restore(); } }
  }
}

export const sf02: StyleRenderer = {
  key: "sf02-midnight-dossiers", version: 1,
  drawScene(c, style, scene, lf) {
    const dur = Math.max(2, scene.endFrame - scene.startFrame), u = lf / Math.max(1, dur - 1);
    c.save(); c.beginPath(); c.rect(0, 0, W, H); c.clip();
    // suspense cut: at ~55% jump to a tighter framing; slow push before it
    const cut = Math.floor(dur * (0.5 + 0.12 * hash(scene.seed))), after = lf >= cut && (scene.motif === "run" || scene.motif === "dilemma" || scene.motif === "discover");
    const z = after ? (scene.motif === "dilemma" ? 1.08 : 1.18) + 0.04 * u : 1 + 0.07 * u, px = after ? (hash(scene.seed + 3) - 0.5) * 120 : 0, py = after ? -60 : 0;
    c.translate(W / 2 + px, H / 2 + py); c.scale(z, z); c.translate(-W / 2, -H / 2);
    if (scene.motif === "run") c.translate(Math.sin(lf * 1.7) * 3, Math.cos(lf * 2.1) * 3);
    motif(c, scene.motif, lf, dur, scene.seed, u);
    c.restore();
    c.save(); c.globalCompositeOperation = "overlay"; c.globalAlpha = 0.18; c.drawImage(grain() as any, 0, 0, W, H); c.restore();
    const g = c.createRadialGradient(W / 2, H / 2, 480, W / 2, H / 2, 1250); g.addColorStop(0, "rgba(5,8,14,0)"); g.addColorStop(1, "rgba(5,8,14,0.7)"); c.fillStyle = g; c.fillRect(0, 0, W, H);
    // hard cut flash + scene in/out
    if (lf === cut || lf === cut + 1) { c.fillStyle = lf === cut ? "rgba(255,226,170,0.55)" : "rgba(11,16,26,0.35)"; c.fillRect(0, 0, W, H); }
    const tf = style.motion.transitionFrames, a = Math.min(lf / tf, (dur - 1 - lf) / tf);
    if (a < 1) { c.fillStyle = `rgba(11,16,26,${clamp(1 - a)})`; c.fillRect(0, 0, W, H); }
  },
};
