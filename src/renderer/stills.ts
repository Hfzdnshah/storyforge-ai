import { loadImage, type Image } from "@napi-rs/canvas";
export { loadImage };

/** Cover-fit `img` into the 1080x1920 logical canvas with a slow zoom + drift (Ken Burns). `lf` = frame in scene, `dur` = scene frames. */
export function drawStill(c: any, img: Image, lf: number, dur: number, seed: number) {
  const W = 1080, H = 1920; const t = dur > 1 ? lf / (dur - 1) : 0; const zoom = 1 + 0.12 * t;
  const cover = Math.max(W / img.width, H / img.height); const dir = ((seed % 4) + 4) % 4;
  const dx = (dir === 0 ? -1 : dir === 1 ? 1 : 0) * 30 * (t - 0.5), dy = (dir === 2 ? -1 : dir === 3 ? 1 : 0) * 40 * (t - 0.5);
  c.save(); c.translate(W / 2 + dx, H / 2 + dy); c.scale(cover * zoom, cover * zoom); c.drawImage(img, -img.width / 2, -img.height / 2); c.restore();
}
