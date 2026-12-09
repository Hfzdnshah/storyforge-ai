import type { PortType, AssetRef, NodeStatus } from "../schema/index.js";
import type { z } from "zod";

export interface PortDef { key: string; type: PortType; required?: boolean; multiple?: boolean }
export interface Capabilities { cpu: boolean; gpu: boolean; network: boolean; paid: boolean; mutates: boolean; cacheable: boolean }
export type Values = Record<string, unknown>;

export interface ExecContext {
  runId: string; nodeId: string; dataRoot: string; seed: number;
  signal: AbortSignal;
  approvals: Record<string, { artifactHash: string; decision: "approve" | "reject" }>;
  log(msg: string): void;
  progress(fraction: number, note?: string): void;
  /** Resolve an AssetRef to an absolute path (traversal-checked). */
  absPath(a: AssetRef | string): string;
  /** Move/copy a produced file into the content-addressed asset store. */
  storeFile(srcAbs: string, opts: { mime: string; width?: number; height?: number; durationMs?: number; fps?: number; origin?: string; license?: string; ext?: string; meta?: Record<string, unknown>; move?: boolean }): Promise<AssetRef>;
  storeBuffer(buf: Buffer, opts: { mime: string; ext: string; origin?: string; license?: string; meta?: Record<string, unknown> }): Promise<AssetRef>;
  tmpDir(): string;
  /** Trusted environment-level services (comfy, publishing...) injected by host. */
  services: Record<string, unknown>;
}

export type ExecResult = Values | { __waiting: true; reason: string; artifactHash: string };

export interface NodeDefinition {
  type: string; version: number; label: string; category: string; description: string;
  inputs: PortDef[]; outputs: Array<{ key: string; type: PortType }>;
  paramsSchema: z.ZodTypeAny;
  capabilities: Capabilities;
  /** extra fingerprint, e.g. provider/model version */
  fingerprint?(params: any): string;
  /** heavy nodes run one at a time */
  heavy?: boolean;
  /** approval gate: executor handles waiting state */
  approval?: boolean;
  /** unavailable nodes are listed but never execute */
  unavailable?: string;
  execute(ctx: ExecContext, inputs: Values, params: any): Promise<ExecResult>;
}

export interface RunEvent { seq: number; runId: string; nodeId?: string; kind: string; status?: NodeStatus; data?: unknown; at: number }
export interface NodeRunRecord { runId: string; nodeId: string; status: NodeStatus; inputHash?: string; cacheKey?: string; outputs?: Values; error?: string; startedAt?: number; finishedAt?: number; attempt: number; externalJobId?: string; cacheHit?: boolean }
