import { ComfyError, type ComfyErrorCode } from "./errors.js";

/** Transient ComfyUI failures worth one more try for a single scene. Config problems (missing model/node, bad graph, blocked host), OOM, not-running and cancellation are never retried. */
const RETRYABLE = new Set<ComfyErrorCode>(["TIMEOUT", "UNREACHABLE", "JOB_LOST", "EXECUTION_ERROR", "NO_OUTPUT", "STALE_OUTPUT", "MALFORMED_RESPONSE", "HTTP_ERROR"]);
export const isRetryableComfy = (e: unknown): boolean => e instanceof ComfyError && RETRYABLE.has(e.code);

/** Names the scene in an error without changing its class or code (so hints and codes still work). Idempotent. */
export function tagScene<E>(e: E, sceneId: string): E {
  if (e instanceof Error && !e.message.startsWith(`scene ${sceneId}:`)) e.message = `scene ${sceneId}: ${e.message}`; return e;
}
/**
 * Runs one scene's work up to `attempts` times. Only this scene is repeated: scenes already finished are cached by the caller, so a
 * failure never redoes earlier work. Aborted runs and non-retryable errors are thrown at once, tagged with the scene id.
 */
export async function retryScene<T>(sceneId: string, work: (attempt: number) => Promise<T>, o: { attempts?: number; signal?: AbortSignal; log?: (m: string) => void; retryable?: (e: unknown) => boolean; delayMs?: number } = {}): Promise<T> {
  const max = o.attempts ?? 2, can = o.retryable ?? isRetryableComfy;
  for (let a = 1; ; a++) {
    try { return await work(a); }
    catch (e) {
      if (o.signal?.aborted || a >= max || !can(e)) throw tagScene(e, sceneId);
      o.log?.(`scene ${sceneId}: attempt ${a} failed (${(e as Error).message.slice(0, 160)}); retrying this scene only`);
      await new Promise(r => setTimeout(r, o.delayMs ?? 1000));
    }
  }
}
