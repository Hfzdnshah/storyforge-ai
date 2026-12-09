/** Estimated speech time for narration at `wpm` words/minute, plus a small lead/tail pad. Real engines vary ~±15%, so callers should warn, not block. */
export const PAD_SEC = 0.3;
export function speechSeconds(narration: string, wpm: number): number {
  const words = narration.trim().split(/\s+/).filter(Boolean).length; return words ? words / (wpm / 60) + PAD_SEC : 0;
}
export interface NarrationFit { needSec: number; sceneSec: number; over: boolean; suggestSec: number }
/** `over` is true when the estimated speech is longer than the scene (the voice node would clip it). `suggestSec` is the scene length rounded up to 0.5s with 10% headroom. */
export function narrationFit(narration: string, sceneSec: number, wpm: number): NarrationFit {
  const needSec = speechSeconds(narration, wpm); const over = needSec > sceneSec;
  return { needSec, sceneSec, over, suggestSec: Math.ceil(needSec * 1.1 * 2) / 2 };
}
