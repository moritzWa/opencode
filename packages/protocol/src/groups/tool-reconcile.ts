import { SessionToolReconcile } from "@opencode/schema/session-tool-reconcile"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { ConflictError, ForbiddenError, SessionNotFoundError, UnauthorizedError } from "../errors.js"

export const TOOL_RECONCILE_PATH = "/api/experimental/recovery/tool/reconcile"

export const ToolReconcileEndpoint = HttpApiEndpoint.post("recovery.reconcileTool", TOOL_RECONCILE_PATH, {
  payload: SessionToolReconcile.Request,
  success: HttpApiSchema.NoContent,
  error: [ConflictError, ForbiddenError, SessionNotFoundError, UnauthorizedError],
}).annotateMerge(OpenApi.annotations({
  identifier: "experimental.recovery.reconcileTool",
  summary: "Record a verified orphaned tool outcome",
  description: "Authenticated operator attestation of one externally verified outcome, without executing a tool or resuming the Session. Requires storage_recovery at the saved Session Location and no recoverable owner. Never a request to retry, guess, or continue. Experimental: may change without compatibility guarantees.",
  transform: (operation) => ({ ...operation, tags: ["experimental"] }),
}))
