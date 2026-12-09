import { createCanvas, type Canvas } from "@napi-rs/canvas";
import type { StyleRenderer, Ctx, StyleSpec, SceneRender } from "./types.js";
import { rng, clamp, lerp, easeInOut, easeOut } from "./common.js";

const W = 1080, H = 1920;
const UMBER = "#2d1d15", INDIGO = "#2a2540";
let grain: Canvas | null = null;
function getGrain(): Canvas {
  if (grain) return grain; const g = createCanvas(270, 480); const c = g.getContext("2d"); const r = rng(77);
  const id = c.createImageData(270, 480);
  for (let i = 0; i < id.data.length; i += 4) { const v = 120 + Math.floor(r() * 120); id.data[i] = v; id.data[i + 1] = v - 6; id.data[i + 2] = v - 18; id.data[i + 3] = 255; }
  c.putImageData(id, 0, 0); grain = g; return g;
}
function sky(c: Ctx, top: string, bot: string) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, top); g.addColorStop(1, bot); c.fillStyle = g; c.fillRect(0, 0, W, H); }
function hills(c: Ctx, baseY: number, amp: number, freq: number, phase: number, color: string, shift: number) {
  c.beginPath(); c.moveTo(-20, H + 20);
  for (let x = -20; x <= W + 20; x += 20) c.lineTo(x, baseY + Math.sin((x + shift) * freq + phase) * amp + Math.sin((x + shift) * freq * 2.3 + phase * 1.7) * amp * 0.35);
  c.lineTo(W + 20, H + 20); c.closePath(); c.fillStyle = color; c.fill();
}
function glow(c: Ctx, x: number, y: number, r: number, color: string, a: number) {
  const g = c.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, color); g.addColorStop(1, "rgba(255,210,122,0)");
  c.save(); c.globalAlpha = clamp(a); c.fillStyle = g; c.fillRect(x - r, y - r, r * 2, r * 2); c.restore();
}
function lantern(c: Ctx, x: number, y: number, s: number, brightness: number, t: number) {
  const fl = 0.9 + 0.1 * Math.sin(t * 0.55) + 0.05 * Math.sin(t * 1.3);
  glow(c, x, y, 420 * s * (0.5 + brightness), "#ffe3a1", 0.85 * brightness * fl);
  glow(c, x, y, 130 * s, "#fff4cf", 0.95 * brightness);
  c.save(); c.translate(x, y); c.scale(s, s);
  c.strokeStyle = UMBER; c.lineWidth = 6; c.beginPath(); c.arc(0, -52, 22, Math.PI, 0); c.stroke(); // handle
  c.fillStyle = UMBER; c.fillRect(-26, -46, 52, 10); c.fillRect(-26, 36, 52, 10);
  c.beginPath(); c.moveTo(-28, -36); c.lineTo(28, -36); c.lineTo(34, 36); c.lineTo(-34, 36); c.closePath();
  c.fillStyle = `rgba(255,${Math.floor(200 + 40 * brightness)},${Math.floor(110 + 90 * brightness)},${0.35 + 0.65 * brightness})`; c.fill(); c.strokeStyle = UMBER; c.lineWidth = 5; c.stroke();
  c.beginPath(); c.ellipse(0, 6, 9, 17 * fl, 0, 0, Math.PI * 2); c.fillStyle = "#fffbe8"; c.globalAlpha = brightness; c.fill();
  c.restore();
}
function courier(c: Ctx, x: number, y: number, s: number, t: number, pose: "run" | "stand" | "kneel" | "hold", face = 1, scarf = "#c4623a") {
  c.save(); c.translate(x, y); c.scale(s * face, s); c.fillStyle = UMBER; c.strokeStyle = UMBER; c.lineCap = "round"; c.lineJoin = "round";
  const sw = pose === "run" ? Math.sin(t * 0.55) : 0; const bob = pose === "run" ? Math.abs(Math.sin(t * 0.55)) * 8 : 0;
  c.translate(0, -bob);
  if (pose !== "kneel") { // legs
    c.lineWidth = 20; c.beginPath(); c.moveTo(-8, -110); c.lineTo(-8 + sw * 46, 0); c.moveTo(10, -110); c.lineTo(10 - sw * 46, 0); c.stroke();
  } else { c.lineWidth = 22; c.beginPath(); c.moveTo(-6, -64); c.lineTo(-48, -6); c.lineTo(8, -6); c.stroke(); }
  const top = pose === "kneel" ? -64 : -110;
  c.beginPath(); c.moveTo(-34, top); c.quadraticCurveTo(-40, top - 80, -18, top - 150); c.lineTo(18, top - 150); c.quadraticCurveTo(40, top - 80, 34, top); c.closePath(); c.fill(); // cloak
  c.beginPath(); c.arc(0, top - 178, 30, 0, Math.PI * 2); c.fill(); // head
  c.fillStyle = "#e6c9a0"; c.beginPath(); c.arc(8, top - 176, 12, 0, Math.PI * 2); c.fill(); // face glint
  c.strokeStyle = scarf; c.lineWidth = 14; c.beginPath(); c.moveTo(-6, top - 148);
  for (let i = 1; i <= 6; i++) c.lineTo(-6 - i * 18, top - 148 + Math.sin(t * 0.4 + i * 0.9) * (pose === "run" ? 14 : 5) + i * 3);
  c.stroke();
  c.fillStyle = UMBER; c.fillRect(-46, top - 112, 26, 56); // satchel
  c.strokeStyle = UMBER; c.lineWidth = 16; c.beginPath();
  if (pose === "hold") { c.moveTo(14, top - 130); c.lineTo(60, top - 190); } else if (pose === "run") { c.moveTo(14, top - 120); c.lineTo(40 + sw * 30, top - 70); } else { c.moveTo(14, top - 120); c.lineTo(40, top - 64); }
  c.stroke(); c.restore();
}
function house(c: Ctx, x: number, y: number, w: number, h: number, lit: number, color: string) {
  c.fillStyle = color; c.fillRect(x, y - h, w, h); c.beginPath(); c.moveTo(x - 14, y - h); c.lineTo(x + w / 2, y - h - w * 0.45); c.lineTo(x + w + 14, y - h); c.closePath(); c.fill();
  const wx = x + w * 0.3, wy = y - h * 0.6, ww = w * 0.4, wh = h * 0.3;
  c.fillStyle = lit > 0.02 ? `rgba(255,${200 + 30 * lit},${110 + 80 * lit},${0.25 + 0.75 * lit})` : "rgba(20,14,12,0.6)"; c.fillRect(wx, wy, ww, wh);
  if (lit > 0.3) glow(c, wx + ww / 2, wy + wh / 2, 120, "#ffd27a", lit * 0.6);
}
function motes(c: Ctx, seed: number, f: number, n: number, color: string, rise = 1, areaTop = 0) {
  const r = rng(seed); c.fillStyle = color;
  for (let i = 0; i < n; i++) { const x0 = r() * W, y0 = areaTop + r() * (H - areaTop), sp = 0.4 + r() * 1.2, ph = r() * 6.28, sz = 2 + r() * 5;
    const x = (x0 + Math.sin(f * 0.02 * sp + ph) * 40 + W * 2) % W, y = ((y0 - f * sp * rise * 1.4) % H + H) % H;
    c.globalAlpha = 0.25 + 0.5 * Math.abs(Math.sin(f * 0.04 + ph)); c.beginPath(); c.arc(x, y, sz, 0, 6.283); c.fill(); }
  c.globalAlpha = 1;
}
function paper(c: Ctx, alpha = 0.16) { c.save(); c.globalCompositeOperation = "multiply"; c.globalAlpha = alpha; c.drawImage(getGrain() as any, 0, 0, W, H); c.restore(); }
function vignette(c: Ctx, a: number) { const g = c.createRadialGradient(W / 2, H / 2, 500, W / 2, H / 2, 1250); g.addColorStop(0, "rgba(20,10,8,0)"); g.addColorStop(1, `rgba(20,10,8,${a})`); c.fillStyle = g; c.fillRect(0, 0, W, H); }

function drawMotif(c: Ctx, p: StyleSpec["palette"], motif: string, t: number, f: number, dur: number, seed: number) {
  const u = clamp(f / Math.max(1, dur - 1));
  const camX = lerp(0, -60, easeInOut(u)); // parallax travel
  switch (motif) {
    case "run": { // urgent hook: dusk sprint, flickering lantern
      sky(c, "#f0a860", "#5b3a4c"); glow(c, 760, 560, 520, "#ffcf8a", 0.7);
      hills(c, 1040, 70, 0.006, 0, "#8a5a52", camX * 0.3 + f * 1.2); hills(c, 1190, 90, 0.008, 2, "#6a3f3c", camX * 0.6 + f * 2.4);
      house(c, 700 - f * 3 % 1400 + 1400, 1230, 150, 120, 0.4, "#3a2a2a");
      hills(c, 1420, 60, 0.011, 4, UMBER, f * 6);
      const bx = lerp(260, 520, easeOut(u)); courier(c, bx, 1450, 1.45, f, "run");
      lantern(c, bx + 110, 1280, 1.0, 0.45 + 0.4 * Math.abs(Math.sin(f * 0.37)), f);
      motes(c, seed, f, 40, "#ffe9b8", 1, 600); break; }
    case "discover": {
      sky(c, "#d9b88a", "#6b4d52"); hills(c, 1080, 80, 0.005, 1, "#8d6a5a", camX * 0.4); hills(c, 1300, 70, 0.007, 3, "#5d4a3e", camX * 0.8);
      hills(c, 1500, 50, 0.01, 0, UMBER, 0);
      const lit = easeInOut(u); glow(c, 540, 1420, 500 * (0.4 + lit), "#ffe3a1", 0.8 * lit);
      lantern(c, 640, 1430, 1.5 + 0.4 * lit, 0.25 + 0.75 * lit, f); courier(c, 400, 1520, 1.5, f, "kneel");
      motes(c, seed, f, 55, "#fff0c4", 1, 900); break; }
    case "dilemma": { // split: dark hiding side vs warm village side
      sky(c, "#4a3f68", "#2a2540"); c.save(); c.beginPath(); c.rect(W / 2, 0, W / 2, H); c.clip(); sky(c, "#f2c27e", "#a66a4a"); c.restore();
      hills(c, 1250, 60, 0.007, 2, "#1c1830", 0); c.save(); c.beginPath(); c.rect(W / 2, 0, W / 2, H); c.clip(); hills(c, 1250, 60, 0.007, 2, "#7a4a38", 0); c.restore();
      const lit = 0.55 + 0.45 * Math.sin(u * 9);
      for (let i = 0; i < 3; i++) house(c, 600 + i * 150, 1340 + (i % 2) * 20, 120, 100 + i * 14, 0.6 + 0.3 * lit, "#4a2f26");
      c.fillStyle = "rgba(0,0,0,0.35)"; c.fillRect(0, 0, W / 2, H); // shadow side
      const cx = lerp(560, 520, Math.sin(u * 6) * 0.5 + 0.5); courier(c, cx, 1620, 1.35, f, "stand");
      lantern(c, cx + 100, 1440, 1.1, 0.2 + 0.6 * (0.5 + 0.5 * Math.sin(u * 11)), f);
      c.fillStyle = "rgba(255,246,227,0.9)"; c.fillRect(W / 2 - 3, 300, 6, 1200); motes(c, seed, f, 25, "#ffe9b8", 0.5, 400); break; }
    case "choice": {
      sky(c, "#f7c98a", "#8f5a44"); glow(c, 540, 420, 600, "#fff1c9", 0.5 * easeInOut(u) + 0.2);
      hills(c, 1100, 70, 0.006, 5, "#a56f50", camX * 0.4); hills(c, 1290, 70, 0.008, 1, "#6e4636", camX * 0.7);
      for (let i = 0; i < 4; i++) house(c, 620 + i * 130 - f * 0.4, 1380, 100, 90 + (i % 3) * 22, easeInOut(u), "#3b2620");
      hills(c, 1530, 40, 0.01, 2, UMBER, 0); const x = lerp(220, 520, easeInOut(u)); courier(c, x, 1620, 1.5, f * 0.5, "run");
      lantern(c, x + 120, 1430, 1.2, 0.5 + 0.5 * easeInOut(u), f); motes(c, seed, f, 50, "#fff0c4", 1, 500); break; }
    default: { // "resolve"
      sky(c, "#ffe2a0", "#e8a56a"); const sun = easeOut(u); glow(c, 540, lerp(900, 520, sun), 800, "#fff3c8", 0.9);
      hills(c, 1150, 70, 0.005, 0, "#c98c5b", camX * 0.3); hills(c, 1330, 80, 0.007, 3, "#8e5a3e", camX * 0.6);
      for (let i = 0; i < 5; i++) house(c, 80 + i * 200, 1420 + (i % 2) * 18, 140, 110 + (i % 3) * 24, clamp(u * 2.2 - i * 0.18), "#3b2620");
      hills(c, 1600, 40, 0.01, 1, UMBER, 0); courier(c, 540, 1690, 1.55, f, "hold");
      lantern(c, 612, 1360, 1.4, 1, f); glow(c, 612, 1360, 900 * easeOut(u), "#fff1c4", 0.5); motes(c, seed, f, 70, "#fff7d8", 1.5, 300); }
  }
  return u;
}

export const sf01: StyleRenderer = {
  key: "sf01-lantern-fables", version: 1,
  drawScene(c, style, scene, lf) {
    const dur = scene.endFrame - scene.startFrame; const g = scene.startFrame + lf;
    c.save();
    // gentle camera push-in
    const u = lf / Math.max(1, dur - 1); const z = 1 + 0.05 * easeInOut(u); c.translate(W / 2, H / 2); c.scale(z, z); c.translate(-W / 2, -H / 2);
    if (scene.motif === "run") c.translate(Math.sin(lf * 0.9) * 3, Math.cos(lf * 1.3) * 3); // urgency jitter
    drawMotif(c, style.palette, scene.motif, g, lf, dur, scene.seed);
    c.restore(); paper(c, 0.14); vignette(c, scene.motif === "dilemma" ? 0.5 : 0.32);
    // fade in/out for scene boundaries
    const tf = style.motion.transitionFrames; const a = Math.min(lf / tf, (dur - 1 - lf) / tf); // fade each side
    if (a < 1) { c.save(); c.globalAlpha = 0.85 * (1 - clamp(a)); c.fillStyle = "#1d1410"; c.fillRect(0, 0, W, H); c.restore(); }
  },
};
