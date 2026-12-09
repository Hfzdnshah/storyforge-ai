import { assetUrl, type AssetRef } from "./api";

export const Badge = ({ status, children }: { status: string; children?: React.ReactNode }) => <span className={`badge ${status}`} data-status={status}>{children ?? status.replace("_", " ")}</span>;

/** Video uses a plain <video src>; the API answers Range requests (206) so seeking works without downloading everything. */
export function AssetView({ asset, label }: { asset: AssetRef; label?: string }) {
  const url = assetUrl(asset);
  const cap = <div className="muted mono" style={{ marginTop: 3 }}>{label ? `${label} · ` : ""}{asset.mime}{asset.width ? ` · ${asset.width}x${asset.height}` : ""}{asset.durationMs ? ` · ${(asset.durationMs / 1000).toFixed(1)}s` : ""} · {(asset.size / 1024).toFixed(0)} KB · sha {asset.sha256.slice(0, 10)}</div>;
  if (asset.mime.startsWith("video/")) return <div><video className="preview" data-testid="video-preview" controls preload="metadata" src={url} />{cap}</div>;
  if (asset.mime.startsWith("image/")) return <div style={{ display: "inline-block", maxWidth: 200, verticalAlign: "top" }}><a href={url} target="_blank" rel="noreferrer"><img src={url} alt={label ?? asset.sha256.slice(0, 8)} style={{ height: 150, borderRadius: 6, border: "1px solid var(--line)" }} /></a>{cap}</div>;
  if (asset.mime.startsWith("audio/")) return <div><audio controls preload="metadata" src={url} />{cap}</div>;
  return <div><a href={url} target="_blank" rel="noreferrer">download {asset.mime}</a>{cap}</div>;
}
