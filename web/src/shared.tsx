import { assetUrl, type AssetRef } from "./api";

export const Badge = ({ status, children }: { status: string; children?: React.ReactNode }) => <span className={`badge ${status}`} data-status={status}>{children ?? status.replace("_", " ")}</span>;

/** Video uses a plain <video src>; the API answers Range requests (206) so seeking works without downloading everything. */
export function AssetView({ asset, label, safeZone }: { asset: AssetRef; label?: string; safeZone?: boolean }) {
  const url = assetUrl(asset);
  const cap = <div className="muted mono" style={{ marginTop: 3 }}>{label ? `${label} · ` : ""}{asset.mime}{asset.width ? ` · ${asset.width}x${asset.height}` : ""}{asset.durationMs ? ` · ${(asset.durationMs / 1000).toFixed(1)}s` : ""} · {(asset.size / 1024).toFixed(0)} KB · sha {asset.sha256.slice(0, 10)}</div>;
  if (asset.mime.startsWith("video/")) return <div><div className="vwrap"><video className="preview" data-testid="video-preview" controls preload="metadata" src={url} />{safeZone && <SafeZones />}</div>{cap}</div>;
  if (asset.mime.startsWith("image/")) return <div style={{ display: "inline-block", maxWidth: 200, verticalAlign: "top" }}><a href={url} target="_blank" rel="noreferrer"><img src={url} alt={label ?? asset.sha256.slice(0, 8)} style={{ height: 150, borderRadius: 6, border: "1px solid var(--line)" }} /></a>{cap}</div>;
  if (asset.mime.startsWith("audio/")) return <div><audio controls preload="metadata" src={url} />{cap}</div>;
  return <div><a href={url} target="_blank" rel="noreferrer">download {asset.mime}</a>{cap}</div>;
}

/** Approximate vertical-video UI overlays (Shorts/Reels/TikTok): keep text and faces out of the shaded areas. Platforms change their UI; treat as a guide. */
export const SafeZones = () => (
  <div className="safezones" data-testid="safe-zones" aria-hidden>
    <div className="sz top"><span>top bar</span></div><div className="sz bottom"><span>caption / CTA area</span></div><div className="sz right"><span>actions</span></div>
  </div>
);
