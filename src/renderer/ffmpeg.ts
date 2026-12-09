import { spawn } from "node:child_process"; import fs from "node:fs";
export function run(bin: string, args: string[], opts: { signal?: AbortSignal } = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((res, rej) => {
    const p = spawn(bin, args, { signal: opts.signal }); let o = "", e = "";
    p.stdout.on("data", d => (o += d)); p.stderr.on("data", d => (e = (e + d).slice(-20000)));
    p.on("error", rej); p.on("close", code => res({ stdout: o, stderr: e, code: code ?? -1 }));
  });
}
export async function ffprobe(file: string) {
  const r = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
  if (r.code !== 0) throw new Error("ffprobe failed: " + r.stderr.slice(-300)); return JSON.parse(r.stdout);
}
export async function fullDecode(file: string): Promise<{ ok: boolean; errors: string }> {
  const r = await run("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
  return { ok: r.code === 0 && r.stderr.trim() === "", errors: r.stderr.trim().slice(0, 500) };
}
/** Spawn ffmpeg reading raw RGBA frames from stdin; returns writer. */
export function rawEncoder(out: string, w: number, h: number, fps: number, crf = 20, signal?: AbortSignal) {
  const args = ["-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${w}x${h}`, "-r", String(fps), "-i", "-", "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", String(crf), "-pix_fmt", "yuv420p", "-r", String(fps), "-movflags", "+faststart", out];
  const p = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"], signal }); let err = "";
  p.stderr.on("data", d => (err = (err + d).slice(-4000)));
  const closed = new Promise<void>((res, rej) => { p.on("error", rej); p.on("close", c => c === 0 ? res() : rej(new Error(`ffmpeg exited ${c}: ${err}`))); });
  closed.catch(() => {}); p.stdin.on("error", () => {});
  return {
    async write(buf: Buffer) { if (!p.stdin.write(buf)) await new Promise<void>(r => { p.stdin.once("drain", r); p.once("close", () => r()); }); },
    async end() { p.stdin.end(); await closed; if (!fs.existsSync(out)) throw new Error("no output"); }, abort() { p.kill("SIGKILL"); },
  };
}
