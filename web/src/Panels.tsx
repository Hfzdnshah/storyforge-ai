import { useCallback, useRef, useState } from "react";

/** Width persisted in localStorage so panel layout survives reloads. */
export function usePanelSize(key: string, initial: number, min: number, max: number) {
  const [size, setSize] = useState(() => { const v = Number(localStorage.getItem(`sf.panel.${key}`)); return v >= min && v <= max ? v : initial; });
  const set = useCallback((n: number) => { const c = Math.min(max, Math.max(min, Math.round(n))); setSize(c); localStorage.setItem(`sf.panel.${key}`, String(c)); }, [key, min, max]);
  return [size, set] as const;
}

/** Vertical drag handle. `side` says which neighbour it resizes: "left" grows rightwards, "right" grows leftwards. Keyboard: arrows. */
export function Splitter({ size, set, side, label, min, max }: { size: number; set: (n: number) => void; side: "left" | "right"; label: string; min: number; max: number }) {
  const start = useRef<{ x: number; s: number } | null>(null);
  const dir = side === "left" ? 1 : -1;
  return (
    <div className="splitter" role="separator" aria-orientation="vertical" aria-label={label} aria-valuemin={min} aria-valuemax={max} aria-valuenow={size} tabIndex={0}
      onPointerDown={e => { start.current = { x: e.clientX, s: size }; (e.target as HTMLElement).setPointerCapture(e.pointerId); }}
      onPointerMove={e => { if (start.current) set(start.current.s + (e.clientX - start.current.x) * dir); }}
      onPointerUp={() => { start.current = null; }}
      onDoubleClick={() => set(Math.round((min + max) / 2))}
      onKeyDown={e => { if (e.key === "ArrowLeft") set(size - 16 * dir); else if (e.key === "ArrowRight") set(size + 16 * dir); else return; e.preventDefault(); }} />
  );
}
