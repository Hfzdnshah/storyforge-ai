import type { StyleRenderer, Ctx } from "./types.js";
import { clamp, lerp, easeInOut, easeOut } from "./common.js";

// SF04 Tiny Clay Town: rounded pastel clay shapes, layered depth, springy bounce.
const W = 1080, H = 1920;
const INK = "#5a4a5e";
const hash = (n: number) => { const s = Math.sin(n * 78.233 + 12.9898) * 43758.5453; return s - Math.floor(s); };
const pop = (t: number) => t <= 0 ? 0 : t >= 1.6 ? 1 : 1 - Math.exp(-6.5 * t) * Math.cos(10.5 * t); // damped spring 0..1 (overshoots)
const PAL = { sky: "#bfe3f2", peach: "#ffc9b0", mint: "#b7e4c7", butter: "#ffe9a8", lilac: "#d4c1ec", pink: "#ffb8cc", rose: "#f5a3a0", cream: "#fff3dc" };

function shade(hex: string, a: number): string { // a>0 lighten toward white, a<0 darken
  if (hex.length === 4) hex = "#" + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3];
  const n = parseInt(hex.slice(1), 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255, t = a < 0 ? 0 : 255, k = Math.abs(a);
  const m = (v: number) => Math.round(v + (t - v) * k); return `rgb(${m(r)},${m(g)},${m(b)})`;
}
/** clay slab: soft shadow, body, rim-dark bottom, light top-left highlight */
function slab(c: Ctx, x: number, y: number, w: number, h: number, r: number, col: string, shadow = true) {
  if (shadow) { c.fillStyle = "rgba(90,74,94,0.16)"; c.beginPath(); c.roundRect(x + 6, y + 14, w, h, r); c.fill(); }
  c.fillStyle = shade(col, -0.14); c.beginPath(); c.roundRect(x, y, w, h, r); c.fill();
  c.fillStyle = col; c.beginPath(); c.roundRect(x, y, w, h - Math.min(14, h * 0.12), r); c.fill();
  c.fillStyle = "rgba(255,255,255,0.28)"; c.beginPath(); c.roundRect(x + w * 0.1, y + h * 0.08, w * 0.34, Math.min(16, h * 0.14), 8); c.fill();
}
function ball(c: Ctx, x: number, y: number, rx: number, ry: number, col: string, shadow = true) {
  if (shadow) { c.fillStyle = "rgba(90,74,94,0.16)"; c.beginPath(); c.ellipse(x + 5, y + 12, rx, ry, 0, 0, 6.2832); c.fill(); }
  c.fillStyle = shade(col, -0.14); c.beginPath(); c.ellipse(x, y, rx, ry, 0, 0, 6.2832); c.fill();
  c.fillStyle = col; c.beginPath(); c.ellipse(x, y - ry * 0.06, rx * 0.97, ry * 0.9, 0, 0, 6.2832); c.fill();
  c.fillStyle = "rgba(255,255,255,0.3)"; c.beginPath(); c.ellipse(x - rx * 0.35, y - ry * 0.45, rx * 0.28, ry * 0.16, -0.5, 0, 6.2832); c.fill();
}
function sky(c: Ctx, top: string, bot: string) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, top); g.addColorStop(1, bot); c.fillStyle = g; c.fillRect(-60, -60, W + 120, H + 120); }
function cloud(c: Ctx, x: number, y: number, s: number, col = "#ffffff") { c.save(); c.translate(x, y); c.scale(s, s); c.globalAlpha = 0.95; ball(c, 0, 0, 90, 46, col, false); ball(c, -60, 14, 60, 36, col, false); ball(c, 62, 16, 66, 38, col, false); c.restore(); }
function cloudsAt(c: Ctx, f: number, seed: number, y0: number, n = 3) { for (let i = 0; i < n; i++) cloud(c, ((hash(seed + i) * 1400 + f * (0.4 + i * 0.25)) % 1400) - 160, y0 + i * 110 + hash(seed + i * 3) * 60, 0.9 + hash(i + seed) * 0.6); }
function hillLayer(c: Ctx, base: number, scroll: number, col: string, sz: number, spacing: number, seed: number) {
  const off = ((scroll % spacing) + spacing) % spacing, i0 = Math.floor(scroll / spacing);
  for (let i = -1; i < W / spacing + 2; i++) { const id = i0 + i, rx = sz * (0.8 + hash(id + seed) * 0.5); ball(c, i * spacing - off, base, rx, rx * 0.55, col, false); }
  c.fillStyle = col; c.fillRect(-10, base, W + 20, H * 2);
}
function house(c: Ctx, x: number, y: number, w: number, h: number, body: string, roof: string, s = 1, a = 1) {
  if (s <= 0.01 || a <= 0) return; c.save(); c.globalAlpha = a; c.translate(x, y); c.scale(s, s * (0.9 + 0.1 * s));
  slab(c, -w / 2, -h, w, h, 26, body); // body
  c.lineJoin = "round"; c.fillStyle = shade(roof, -0.14); c.strokeStyle = shade(roof, -0.14); c.lineWidth = 40;
  c.beginPath(); c.moveTo(-w / 2 - 6, -h + 10); c.lineTo(0, -h - w * 0.42); c.lineTo(w / 2 + 6, -h + 10); c.closePath(); c.fill(); c.stroke();
  c.fillStyle = roof; c.strokeStyle = roof; c.lineWidth = 34; c.beginPath(); c.moveTo(-w / 2 - 6, -h + 4); c.lineTo(0, -h - w * 0.42 - 4); c.lineTo(w / 2 + 6, -h + 4); c.closePath(); c.fill(); c.stroke();
  slab(c, -w * 0.12, -h * 0.5, w * 0.24, h * 0.5, 16, shade(roof, -0.1), false); slab(c, -w * 0.38, -h * 0.78, w * 0.22, w * 0.22, 12, PAL.cream, false); slab(c, w * 0.16, -h * 0.78, w * 0.22, w * 0.22, 12, PAL.cream, false);
  c.restore();
}
function tree(c: Ctx, x: number, y: number, s: number, col = "#8fd1a6") { c.save(); c.translate(x, y); c.scale(s, s); slab(c, -14, -70, 28, 70, 10, "#d9b38c", false); ball(c, 0, -120, 62, 66, col); c.restore(); }
function pip(c: Ctx, x: number, y: number, s: number, sx: number, sy: number, face = 1, look = 0, col = PAL.peach, mood = 0) {
  c.save(); c.translate(x, y); c.scale(s * face, s); c.fillStyle = "rgba(90,74,94,0.18)"; c.beginPath(); c.ellipse(0, 6, 62 * sx, 14, 0, 0, 6.2832); c.fill();
  c.scale(sx, sy); ball(c, -26, -10, 24, 16, shade(col, -0.1), false); ball(c, 26, -10, 24, 16, shade(col, -0.1), false);
  slab(c, -62, -150, 124, 140, 58, col, false); c.fillStyle = shade(PAL.pink, 0); c.globalAlpha = 0.7; c.beginPath(); c.ellipse(-40, -66, 16, 10, 0, 0, 6.2832); c.ellipse(40, -66, 16, 10, 0, 0, 6.2832); c.fill(); c.globalAlpha = 1;
  c.fillStyle = INK; c.beginPath(); c.ellipse(-24 + look, -88, 8, 12, 0, 0, 6.2832); c.ellipse(24 + look, -88, 8, 12, 0, 0, 6.2832); c.fill();
  c.strokeStyle = INK; c.lineWidth = 5; c.lineCap = "round"; c.beginPath(); if (mood) c.ellipse(look, -60, 14, 12, 0, 0, Math.PI); else c.arc(look, -66, 12, 0.2, Math.PI - 0.2); c.stroke();
  ball(c, 0, -160, 18, 20, shade(col, -0.2), false); c.restore();
}
function star(c: Ctx, x: number, y: number, r: number, col: string, rot = 0) { c.save(); c.translate(x, y); c.rotate(rot); c.fillStyle = col; c.strokeStyle = col; c.lineJoin = "round"; c.lineWidth = r * 0.3; c.beginPath(); for (let i = 0; i < 10; i++) { const rr = i % 2 ? r * 0.5 : r, a = i * Math.PI / 5 - Math.PI / 2; c.lineTo(Math.cos(a) * rr, Math.sin(a) * rr); } c.closePath(); c.fill(); c.stroke(); c.restore(); }
function ground(c: Ctx, y: number, col: string) { c.fillStyle = col; c.fillRect(-10, y, W + 20, H * 2); c.fillStyle = shade(col, 0.22); c.fillRect(-10, y, W + 20, 14); }
function road(c: Ctx, pts: [number, number][], wd: number, col: string, p = 1) {
  c.save(); c.lineCap = "round"; c.lineJoin = "round"; for (const [w2, cc, dy] of [[wd + 14, shade(col, -0.16), 10], [wd, col, 0]] as [number, string, number][]) { c.strokeStyle = cc; c.lineWidth = w2; c.beginPath(); pts.forEach(([x, y], i) => { const px = i ? lerp(pts[0][0], x, 1) : x; if (i) c.lineTo(px, y + dy); else c.moveTo(x, y + dy); }); c.stroke(); } c.restore(); void p;
}
function confetti(c: Ctx, f: number, seed: number, n: number) { const cols = [PAL.pink, PAL.butter, PAL.mint, PAL.lilac, PAL.sky]; for (let i = 0; i < n; i++) { const x = hash(i + seed) * W, y = ((hash(i * 3 + seed) * 1500 + f * (6 + hash(i) * 6)) % 1500) + 100, rot = f * 0.08 * (i % 2 ? 1 : -1) + i; c.save(); c.translate(x + Math.sin(f * 0.05 + i) * 20, y); c.rotate(rot); c.fillStyle = cols[i % 5]; c.beginPath(); c.roundRect(-12, -7, 24, 14, 5); c.fill(); c.restore(); } }

function motif(c: Ctx, m: string, f: number, dur: number, seed: number, u: number) {
  const k = (a: number, b: number) => clamp((u - a) / (b - a));
  switch (m) {
    case "run": { // bouncy dash through a parallax town
      sky(c, "#a9dcf0", "#fff0c8"); ball(c, 840, 500, 120, 120, "#ffe28a", false); cloudsAt(c, f, seed, 420);
      hillLayer(c, 1060, f * 1.2, "#cdb8ea", 340, 520, seed); hillLayer(c, 1170, f * 2.6, "#b7e4c7", 260, 400, seed + 5);
      for (let i = 0; i < 4; i++) { const x = ((i * 420 - f * 6) % 1680 + 1680) % 1680 - 200; house(c, x, 1300, 180, 150, [PAL.butter, PAL.pink, PAL.sky, PAL.peach][i], [PAL.rose, "#e8b86b", PAL.lilac, "#9ccfb0"][i]); }
      ground(c, 1300, "#a8dcb4"); road(c, [[-50, 1400], [1130, 1400]], 130, "#f3e3c3");
      const ph = f * 0.42, hop = Math.abs(Math.sin(ph)), air = hop > 0.05, sy = air ? 1 + 0.18 * hop : 1 - 0.2 * (1 - hop * 20 < 0 ? 0 : 1 - hop * 20);
      const px = lerp(300, 560, easeOut(u)); for (let i = 1; i < 5; i++) { c.globalAlpha = 0.5 - i * 0.1; ball(c, px - 100 - i * 36, 1390 - i * 4, 18 + i * 4, 14 + i * 3, "#fff", false); } c.globalAlpha = 1;
      pip(c, px, 1400 - hop * 110, 1.6, 1 / sy * 1.05, sy, 1, 6); break; }
    case "discover": { // a gem pops out of the ground
      sky(c, "#c9e8f5", "#ffeccb"); cloudsAt(c, f, seed, 430, 2); hillLayer(c, 1000, 0, "#d9c9f0", 360, 560, seed); hillLayer(c, 1120, 0, "#b7e4c7", 280, 440, seed + 2); ground(c, 1260, "#a8dcb4");
      for (let i = 0; i < 3; i++) tree(c, 130 + i * 390, 1260 + (i % 2) * 20, 1.2 - (i % 2) * 0.2);
      const gp = pop(k(0.12, 0.6)), gy = 1250 - 330 * gp + Math.sin(f * 0.14) * 12; for (let i = 0; i < 3; i++) { const t = ((f * 0.02 + i / 3) % 1); c.strokeStyle = `rgba(255,255,255,${0.7 * (1 - t) * gp})`; c.lineWidth = 8; c.beginPath(); c.arc(660, gy, 100 + t * 240, 0, 6.2832); c.stroke(); }
      c.save(); c.translate(660, gy); c.scale(gp, gp); c.rotate(Math.sin(f * 0.1) * 0.08); ball(c, 0, 0, 120, 120, PAL.pink); c.fillStyle = "rgba(255,255,255,0.55)"; c.beginPath(); c.moveTo(-60, -20); c.lineTo(-20, -80); c.lineTo(10, -20); c.closePath(); c.fill(); c.restore();
      for (let i = 0; i < 6; i++) { const a = i * 1.047 + f * 0.03, rr = 190 + 24 * Math.sin(f * 0.2 + i); star(c, 660 + Math.cos(a) * rr, gy + Math.sin(a) * rr, 18 + (i % 2) * 8, i % 2 ? PAL.butter : "#fff", f * 0.05); }
      const hp = Math.abs(Math.sin(f * 0.25)) * 0.4 * k(0.5, 0.7); pip(c, 300, 1330 - hp * 90, 1.6, 1, 1 + hp * 0.2, 1, 12, PAL.peach, 1); break; }
    case "dilemma": { // fork in the road, two destinations
      sky(c, "#d9d0f2", "#ffe6d2"); cloudsAt(c, f, seed, 430, 2); hillLayer(c, 1000, 0, "#c3b4e6", 360, 560, seed); ground(c, 1100, "#b9e2c4");
      road(c, [[540, 1420], [540, 1300], [300, 1180], [270, 1060]], 110, "#fbeacb"); road(c, [[540, 1300], [780, 1180], [810, 1060]], 110, "#fbeacb");
      house(c, 270, 1050, 170, 140, PAL.butter, PAL.rose, pop(k(0.05, 0.35))); house(c, 810, 1050, 170, 140, "#c9bfe0", "#8f84b8", pop(k(0.15, 0.45)));
      ball(c, 270, 640, 120, 100, "#fff", false); ball(c, 270, 640, 90, 80, PAL.butter, false); star(c, 270, 640, 50, "#ffd166", f * 0.03);
      const cp = pop(k(0.2, 0.5)); c.save(); c.translate(810, 640); c.scale(cp, cp); ball(c, 0, 0, 120, 100, "#b6b0cc", false); for (let i = 0; i < 4; i++) { const t = ((f * 0.03 + i / 4) % 1); c.fillStyle = "rgba(160,200,240,0.9)"; c.beginPath(); c.ellipse(-60 + i * 40, 90 + t * 120, 7, 13, 0, 0, 6.2832); c.fill(); } c.restore();
      c.fillStyle = "rgba(255,255,255,0.9)"; for (const [bx, by] of [[330, 820], [310, 760], [750, 820], [770, 760]]) { c.beginPath(); c.arc(bx, by, 14, 0, 6.2832); c.fill(); }
      const wob = Math.sin(f * 0.2); pip(c, 540 + wob * 40, 1410, 1.6, 1, 1 + 0.03 * Math.abs(wob), 1, wob * 8, PAL.peach, 1); break; }
    case "choice": { // walks to the chosen house; the other fades
      sky(c, "#c3e6f5", "#fff0cf"); cloudsAt(c, f, seed, 430, 2); hillLayer(c, 1000, 0, "#cdbdeb", 360, 560, seed); ground(c, 1100, "#b0e0bd");
      const t = easeInOut(k(0, 0.7)); road(c, [[540, 1420], [540, 1300], [300, 1180], [270, 1060]], 110, "#fbeacb"); road(c, [[540, 1300], [780, 1180], [810, 1060]], 110, "#fff1b8");
      house(c, 270, 1050, 170, 140, PAL.butter, PAL.rose, 1 - 0.35 * t, 1 - 0.7 * t); house(c, 810, 1050, 170, 140, PAL.pink, PAL.lilac, 1 + 0.35 * pop(k(0.3, 0.7)));
      const px = lerp(540, 790, t), py = lerp(1410, 1190, t), hop = Math.abs(Math.sin(f * 0.4)) * (u < 0.75 ? 1 : 0); pip(c, px, py - hop * 50, lerp(1.6, 1.2, t), 1, 1 + hop * 0.1, 1, 8);
      const hs = pop(k(0.6, 0.9)); for (let i = 0; i < 5; i++) { const a = i * 1.2 + f * 0.04, r = 150 * hs + i * 8; star(c, 810 + Math.cos(a) * r, 640 + Math.sin(a) * r * 0.7, 22, i % 2 ? PAL.butter : PAL.pink, a); } break; }
    default: { // resolve: town pops up, confetti, smiling sun
      sky(c, "#bfe6f4", "#ffeccf"); const sp = pop(k(0, 0.3)); c.save(); c.translate(810, 520); c.scale(sp, sp); ball(c, 0, 0, 130, 130, "#ffe28a"); c.fillStyle = INK; c.beginPath(); c.ellipse(-40, -12, 9, 13, 0, 0, 6.2832); c.ellipse(40, -12, 9, 13, 0, 0, 6.2832); c.fill(); c.strokeStyle = INK; c.lineWidth = 7; c.lineCap = "round"; c.beginPath(); c.arc(0, 18, 36, 0.25, Math.PI - 0.25); c.stroke(); c.restore();
      cloudsAt(c, f, seed, 700, 1); hillLayer(c, 960, 0, "#cdbdeb", 360, 560, seed); hillLayer(c, 1060, 0, "#b7e4c7", 300, 440, seed + 4); ground(c, 1200, "#a8dcb4");
      const cols = [PAL.butter, PAL.pink, PAL.sky, PAL.peach, PAL.mint], roofs = [PAL.rose, "#e8b86b", PAL.lilac, "#e58f8f", "#8cc9a6"];
      for (let i = 0; i < 5; i++) house(c, 120 + i * 210, 1260 + (i % 2) * 30, 150, 120 + (i % 3) * 22, cols[i], roofs[i], pop(k(0.1 + i * 0.1, 0.4 + i * 0.1)));
      const hop = Math.abs(Math.sin(f * 0.22)); pip(c, 540, 1190 - hop * 170, 1.6, 1 - hop * 0.05, 1 + hop * 0.12, 1, 0, PAL.peach, 0); confetti(c, f, seed, 36); }
  }
}

export const sf04: StyleRenderer = {
  key: "sf04-tiny-clay-town", version: 1,
  drawScene(c, style, scene, lf) {
    const dur = Math.max(2, scene.endFrame - scene.startFrame), u = lf / Math.max(1, dur - 1);
    c.save(); const z = 1 + 0.03 * easeInOut(u); c.translate(W / 2, H / 2); c.scale(z, z); c.translate(-W / 2, -H / 2);
    c.translate(0, -200); motif(c, scene.motif, lf, dur, scene.seed, u); c.restore();
    // soft pastel wash + bounce-in iris transition
    const tf = style.motion.transitionFrames, a = Math.min(lf / tf, (dur - 1 - lf) / tf);
    if (a < 1) { const r = Math.max(0, easeOut(clamp(a))) * 1250; c.save(); c.fillStyle = "#ffe9d6"; c.beginPath(); c.rect(0, 0, W, H); c.arc(W / 2, H / 2, r, 0, 6.2832, true); c.fill(); c.restore(); }
  },
};
