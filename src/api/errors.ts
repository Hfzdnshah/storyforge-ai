export type ApiCode = "NOT_FOUND" | "VALIDATION" | "STALE_REVISION" | "STALE_APPROVAL" | "INVALID_TRANSITION" | "CONFLICT" | "UNAVAILABLE" | "BAD_REQUEST" | "CUSTOMIZED_WORKFLOW" | "RANGE_NOT_SATISFIABLE" | "INTERNAL" | "SCRIPT_ENGINE_FAILED";
export class ApiError extends Error {
  constructor(public status: number, public code: ApiCode, message: string, public details?: unknown) { super(message); }
  toJSON() { return { code: this.code, message: this.message, ...(this.details !== undefined ? { details: this.details } : {}) }; }
}
export const notFound = (what: string, id?: string) => new ApiError(404, "NOT_FOUND", `${what}${id ? ` ${id}` : ""} not found`);
export const invalid = (message: string, details?: unknown) => new ApiError(422, "VALIDATION", message, details);
export const conflict = (code: ApiCode, message: string, details?: unknown) => new ApiError(409, code, message, details);
