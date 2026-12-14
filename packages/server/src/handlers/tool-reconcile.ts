import { SessionToolReconcile } from "@opencode/core/session/tool-reconcile"
import { ConflictError, ForbiddenError, UnauthorizedError } from "@opencode/protocol/errors"
import type { Request } from "@opencode/schema/session-tool-reconcile"
import { Effect } from "effect"
import type { HttpServerRequest } from "effect/http"
import { HttpApiSchema } from "effect/http-api"
import { ServerAuth } from "../auth"
import { authorizedRequest } from "../middleware/authorization"
import { missingSession } from "./session-error"

export const makeToolReconcile = Effect.gen(function* () {
  const auth = yield* ServerAuth.Config
  const reconcile = yield* SessionToolReconcile.service
  return Effect.fn("ToolReconcileHandler.reconcile")(function* (payload: Request, request: HttpServerRequest.HttpServerRequest) {
    // Unlike ordinary local APIs, recording an external outcome always requires real configured credentials.
    if (!ServerAuth.required(auth) || !(yield* authorizedRequest(request, auth)))
      return yield* new UnauthorizedError({ message: "Operator reconciliation requires configured server authentication and valid credentials." })
    yield* reconcile(payload).pipe(
      Effect.catchTag("Session.NotFoundError", missingSession),
      Effect.catchTag("SessionToolReconcile.DisabledError", () => new ForbiddenError({ message: "Enable experimental.storage_recovery at the saved Session Location to reconcile an orphaned tool." })),
      Effect.catchTag("SessionToolReconcile.ConflictError", (error) => new ConflictError({ message: error.message })),
    )
    return HttpApiSchema.NoContent.make()
  })
})
