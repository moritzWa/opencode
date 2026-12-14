export * as SessionToolReconcile from "./session-tool-reconcile.js"

import { Schema } from "effect"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

const Detail = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65536)).check(
  Schema.makeFilter((value) => value.trim().length > 0 && !/^(?:continue|retry|guess|unknown)[.!?]*$/i.test(value.trim()), { expected: "a verified outcome or concrete verification evidence, not a continuation or retry instruction" }),
)

export const Outcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("success"), text: Detail }),
  Schema.Struct({ status: Schema.Literal("failure"), detail: Detail }),
]).annotate({ identifier: "Session.ToolReconcile.Outcome" })
export type Outcome = typeof Outcome.Type

export const Attestation = Schema.Struct({ verified: Schema.Literal(true), evidence: Detail, outcome: Outcome }).annotate({ identifier: "Session.ToolReconcile.Attestation" })
export interface Attestation extends Schema.Schema.Type<typeof Attestation> {}

/** The authenticated operator attests to an externally verified result, never permission to retry. */
export const Request = Schema.Struct({
  sessionID: SessionID,
  assistantMessageID: SessionMessage.ID,
  callID: Schema.String.check(Schema.isMinLength(1)),
  ...Attestation.fields,
}).annotate({ identifier: "Session.ToolReconcile.Request" })
export interface Request extends Schema.Schema.Type<typeof Request> {}
